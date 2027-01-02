'use strict';
const net = require('node:net');
const fs = require('node:fs');
const path = require('node:path');
const {randomUUID} = require('node:crypto');
const {createInterface} = require('node:readline');
const {dataDir, ompPath, standalone, sessions, agent, primary, legacyAgent} = require('./locations.cjs');
fs.mkdirSync(dataDir,{recursive:true});
const descriptor = path.join(dataDir,'broker.json');
const pipe = `\\\\.\\pipe\\forge-omp-${randomUUID()}`;
const peers = new Set();
const methods = Object.create(null);
let workspace,compactions,changes,shuttingDown=false;
const storage=standalone ? require('./conversation-sync.cjs')({dataDir,sessionDir:sessions,legacyDir:primary?path.join(agent,'sessions'):undefined,ompPath,broadcast}) : null;
const send = (socket, line) => { if (socket.writable) socket.write(line); };
function broadcast(event) {
  storage?.observe(event);
  if (event.type === 'rpc') workspace?.observe(event);
  if (event.type === 'rpc' || event.type === 'worker') {
    compactions?.observe(event);
    changes?.observe(event);
  }
  if (!peers.size) return;
  const line = JSON.stringify({event})+'\n';
  for (const socket of peers) send(socket,line);
}
// Timeouts end only the caller's wait. Ownership lasts through PTY exit or
// ChildProcess close, including when the desktop cancels the force prompt.
async function waitForClose(pending,label){
  let timer;
  try{
    return await Promise.race([pending,new Promise((_,reject)=>{
      timer=setTimeout(()=>reject(Error(`${label}关闭超时，请检查进程状态`)),10000);
    })]);
  }finally{clearTimeout(timer);}
}
async function call(method,params={}) {
  if (!Object.hasOwn(methods,method) || ['observe','remember','close'].includes(method)) throw Error('未知操作 '+method);
  if(method==='termClose'||method==='forceWorker')return waitForClose(methods[method](params),method==='termClose'?'终端':'OMP 进程');
  const value=await methods[method](params);
  if(storage && ['projectEdit','scopeMigrate','move','connect'].includes(method))storage.schedule(true,300);
  if(method==='connect'){
    if(params.id!==value.sid)methods.scopeMigrate({id:params.id,sid:value.sid});
    workspace.remember(params.id,value.messages);
    compactions.remember(params.id,value);
    changes.remember(params.id,value);
  }
  return value;
}
const ctx={broadcast, dataDir, ompPath, call, storage, modes:new Map(),isShuttingDown:()=>shuttingDown,openNative:(mode,spec)=>workspace.termOpen(mode,spec)};
methods.brokerPermissions=require('./process-permissions.cjs');
methods.conversationStorageStatus=()=>storage?.status()??{mode:'jsonl'};
if(primary){
  methods.prepareConversation=async({id})=>{await storage.checkout(id);return true};
  methods.prepareHistory=({id})=>storage.prepareHistory(id);
  methods.removeArchivedConversation=async params=>{
    const deleted=await storage.removeArchived(params);
    ctx.schedules.removeSession(params.id);
    return deleted;
  };
}
methods.refreshConversationStorage=async()=>{await storage?.checkpoint(true);return methods.conversationStorageStatus()};
workspace = require('./workspace.cjs')(ctx);
compactions = require('./compactions.cjs')(ctx);
ctx.recordContext=compactions.recordContext;
ctx.forkPolicy=(cwd,sid,next)=>changes.forkPolicy(cwd,sid,next);
const history=require('./history.cjs')(ctx);
if(standalone){
  const external=legacyAgent && path.isAbsolute(legacyAgent) && path.relative(agent,legacyAgent) ? legacyAgent : undefined;
  const search=ctx.conversationSearch=require('./conversation-search.cjs').createConversationSearch({...ctx,history,legacyAgent:external});
  Object.assign(methods,{searchSources:search.configure,searchIndex:search.searchIndex,archiveSearch:search.archiveSearch});
}
ctx.schedules=require('./schedule.cjs')({dataDir,isShuttingDown:ctx.isShuttingDown,
  deliver:(task,begin)=>omp.wakeSchedule(task,begin),notify:()=>broadcast({type:'schedulesChanged'})});
const omp=require('./omp.cjs')(ctx);
methods.scheduleManage=async({action,id,revision,sid,message,due,everySeconds})=>{
  if(action==='create'){
    const origin=await omp.scheduleOrigin(sid,history.scheduleOrigin);
    if(shuttingDown)throw Error('后台正在退出');
    return ctx.schedules.manage({action,sid,message,due,everySeconds,origin,callId:randomUUID()});
  }
  return ctx.schedules.manage({action,id,revision,message,due,everySeconds});
};
methods.optimizeConversationStorage=()=>{
  if(!storage)throw Error('优化对话数据库仅适用于独立版');
  return storage.optimize(()=>shuttingDown||ctx.modes.size||omp.shutdownWorkers().some(w=>w.busy));
};
const services=require('./mcp-services.cjs').createManager(ctx,omp);
Object.assign(methods,services.api);
ctx.pluginInUse=omp.pluginInUse;
ctx.editFuseProject=omp.editFuseProject;
changes = require('./changes.cjs')({...ctx,fuseParent:omp.fuseParent});
Object.assign(methods,workspace,require('./services.cjs')(ctx),history,require('./agy.cjs'),omp,
  require('./memo.cjs')(ctx),require('./scopes.cjs')(ctx),require('./plugins.cjs')(ctx),require('./sidecars.cjs')(ctx),changes,
  {compactions:compactions.compactions,compactionContext:compactions.compactionContext,projectUsage:compactions.projectUsage});
const server = net.createServer(socket=>{
  peers.add(socket);
  socket.cliOwner=false;
  socket.on('error',()=>socket.destroy());
  socket.on('close',()=>{
    peers.delete(socket);
    if(socket.cliOwner){socket.cliOwner=false;void storage.nativeEnd().catch(e=>console.warn(e.message))}
  });
  const reader = createInterface({input:socket,crlfDelay:Infinity});
  reader.on('error',()=>socket.destroy());
  reader.on('line',async line=>{
    let seq;
    try {
      const req=JSON.parse(line);seq=req.seq;
      if(req.method==='projectRows')throw Error('仅供后台统计使用');
      if(shuttingDown&&req.method!=='shutdownStatus'&&req.method!=='forceWorker')throw Error('后台正在退出');
      if(primary && req.method==='nativeHistoryOpen') {
        if(socket.cliOwner||socket.cliOpening)throw Error('原生会话已登记');
        const ids=req.params?.ids;
        if(ids!=null&&(!Array.isArray(ids)||ids.length>1||ids.some(id=>typeof id!=='string'||!/^[a-f0-9-]{36}$/.test(id))))throw Error('无效会话');
        socket.cliOpening=true;
        try{await storage.nativeStart(ids)}finally{socket.cliOpening=false}
        if(socket.destroyed){await storage.nativeEnd();return}
        socket.cliOwner=true;
        send(socket,JSON.stringify({seq,value:true})+'\n');return;
      }
      if(primary && req.method==='nativeHistoryClose') {
        if(!socket.cliOwner)throw Error('原生会话未登记');
        socket.cliOwner=false;await storage.nativeEnd();
        send(socket,JSON.stringify({seq,value:storage.status()})+'\n');return;
      }
      const value=await call(req.method,req.params);
      send(socket,JSON.stringify({seq,value})+'\n');
    } catch(error){send(socket,JSON.stringify({seq,error:error.message})+'\n');}
  });
});
server.listen(pipe,()=>{
  const tmp=descriptor+'.'+process.pid;
  fs.writeFileSync(tmp,JSON.stringify({pipe,pid:process.pid,root:__dirname,protocol:2}));
  fs.renameSync(tmp,descriptor);
  ctx.schedules.start();
});
function shutdown(){
  if (fs.existsSync(descriptor) && JSON.parse(fs.readFileSync(descriptor,'utf8')).pipe===pipe) fs.unlinkSync(descriptor);
  server.close();process.exit(0);
}
methods.shutdownStatus=()=>({version:1,workers:omp.shutdownWorkers(),terminals:workspace.terminals(),native:omp.nativeModes(),nativeClients:storage?.status().nativeClients||0});
methods.shutdown=async()=>{
  if(shuttingDown)throw Error('后台正在退出');
  shuttingDown=true;
  try{
    if(storage?.status().nativeClients)throw Error('请先退出独立版原生 CLI');
    if (workspace.liveTerminals()||ctx.modes.size) throw Error('仍有任务或终端在运行，请先停止。');
    storage?.setDraining(true);
    await waitForClose(omp.drain(),'OMP 进程');
    // A refused MCP stop must leave the change bridge and search available.
    await services.close();
    const results=await Promise.allSettled([changes.close(),ctx.conversationSearch?.close()]);
    for(const result of results)if(result.status==='rejected')throw result.reason;
    // Search may still have a job using the single database writer until close resolves.
    await storage?.close();
    ctx.schedules.close();
    setTimeout(shutdown,100);
  }catch(error){shuttingDown=false;storage?.setDraining(false);throw error;}
};
let lastConnected=Date.now();
setInterval(async()=>{
  if(peers.size||ctx.schedules.pending){lastConnected=Date.now();return;}
  if(!shuttingDown && Date.now()-lastConnected>300000 && !services.live() && !workspace.liveTerminals() && !ctx.modes.size && !(await call('workers')).some(w=>w.busy)) await methods.shutdown().catch(()=>{lastConnected=Date.now()});
},30000).unref();
