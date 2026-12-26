'use strict';
const fs=require('node:fs');
const path=require('node:path');
const net=require('node:net');
const {spawn}=require('node:child_process');
const {createInterface}=require('node:readline');
const {dataDir}=require('./locations.cjs');
const {setTimeout:delay}=require('node:timers/promises');
const descriptor=path.join(dataDir,'broker.json');
async function dial(){
  if(!fs.existsSync(descriptor))return null;
  const {pipe,root,protocol}=JSON.parse(fs.readFileSync(descriptor,'utf8'));
  // The profile may still belong to the previous installation after a move.
  const legacy=protocol!==2 || !root || !!path.relative(root,__dirname);
  return new Promise((resolve,reject)=>{
    const socket=net.connect(pipe,()=>{
      socket.oldBroker=legacy;
      resolve(socket);
    });
    socket.once('error',e=>['ENOENT','ECONNREFUSED'].includes(e.code)?resolve(null):reject(e));
  });
}
async function start(){
  const old=await dial();if(old)return old;
  fs.mkdirSync(dataDir,{recursive:true});
  const log=fs.openSync(path.join(dataDir,'broker.log'),'a');
  const child=spawn(process.env.FORGE_NODE || 'node',[path.join(__dirname,'daemon.cjs')],{detached:true,windowsHide:true,stdio:['ignore',log,log],env:{...process.env,NODE_NO_WARNINGS:'1'}});
  fs.closeSync(log);child.unref();let failure;
  child.on('error',e=>{failure=e;});
  for(let i=0;i<100;i++){
    if(failure)throw failure;
    if(child.exitCode!==null)break;
    await delay(60);const socket=await dial();if(socket)return socket;
  }
  throw Error('后台启动失败，请查看 '+path.join(dataDir,'broker.log'));
}
module.exports=function(onEvent){
  let link,seq=0;
  const waiting=new Map();
  function connect(){
    if(!link)link=start().then(socket=>{
      const input=createInterface({input:socket,crlfDelay:Infinity});
      socket.on('error',()=>socket.destroy());input.on('error',()=>socket.destroy());
      socket.on('close',()=>{
        link=null;
        for(const req of waiting.values())req.reject(Error('后台连接已断开'));
        waiting.clear();onEvent({type:'disconnect'});
      });
      input.on('line',line=>{
        const m=JSON.parse(line);if(m.event)return onEvent(m.event);
        const req=waiting.get(m.seq);if(!req)return;
        waiting.delete(m.seq);if(m.error)req.reject(Error(m.error));else req.resolve(m.value);
      });return socket;
    },err=>{link=null;throw err;});
    return link;
  }
  return async(method,params={})=>{
    const socket=await connect();
    if(method==='brokerStatus')return {legacy:socket.oldBroker};
    if(socket.oldBroker){
      if(method==='nativeModes')return [];
      if(method==='brokerPermissions')return null;
      if(!['workers','history','shutdown','liveTerminals','agyList','agyRead','transcript'].includes(method))throw Error('上一版后台仍在运行。请等待任务和终端结束，在设置的「运行状态」中退出空闲后台后重新打开。');
    }
    return new Promise((resolve,reject)=>{
      const n=++seq;const line=JSON.stringify({method,params,seq:n})+'\n';waiting.set(n,{resolve,reject});socket.write(line);
    });
  };
};
