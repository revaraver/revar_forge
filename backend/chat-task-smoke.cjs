// Two real FOMP sessions and a target-owned task. Only the provider is local and synthetic.
'use strict'
const fs=require('node:fs'), os=require('node:os'), path=require('node:path')
const http=require('node:http'), assert=require('node:assert/strict')
const {randomUUID}=require('node:crypto'), {once}=require('node:events')
const ompPath=process.env.FORGE_OMP || path.resolve(__dirname,'../.forge-runtime-standalone/runtime/omp/fomp.exe')
process.env.FORGE_OMP=ompPath
const {profile,respond,text,tools,call}=require('./fuse-smoke.cjs')
const {until}=require('./empty-chat-smoke.cjs')

async function main(){
  const original=process.cwd(), base=fs.mkdtempSync(path.join(os.tmpdir(),'forge-chat-task-'))
  const cwd=path.join(base,'project'), dataDir=path.join(base,'data'), source=randomUUID(), target=randomUUID()
  const quote='QUOTE_'+randomUUID(), sample='FILE_'+randomUUID(), marker='CHILD_'+randomUUID()
  const png='iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII='
  const file=path.join(cwd,'shared.txt'), gate=Promise.withResolvers()
  let bridge, error, step=0, child=0, requests=0, done=false, denied=false
  const invoke=(action,fields)=>tools(call('dispatch_'+step++, 'forge_chat',{action,...fields}))
  const diagnostics=[]
  const server=http.createServer(async(req,res)=>{
    if(req.method!=='POST'||req.url!=='/v1/chat/completions')return res.writeHead(404).end()
    try{
      let raw=''; req.setEncoding('utf8');for await(const part of req)raw+=part
      const b=JSON.parse(raw), reply=m=>respond(res,b,m)
      if(!b.tools?.length)return reply(text('Offline'))
      assert(++requests<=12,'unexpected request loop')
      const users=JSON.stringify(b.messages.filter(m=>m.role==='user'))
      if(b.model==='demo-worker'){
        assert(users.includes(marker),'missing original assignment')
        assert(users.includes(quote)&&users.includes(sample)&&users.includes('data:image/'),`missing attached data: ${users.slice(-900)}`)
        assert(!b.tools.some(t=>t.function.name==='forge_chat'))
        child++
        await gate.promise
        return reply(text('TASK_RESULT_3729'))
      }
      assert(users.includes(quote),'target main model woke up')
      const last=b.messages.at(-1)
      if(last.role!=='tool'){
        if(users.includes('BLOCKED_TASK'))return reply(invoke('dispatch',{sessionId:target,message:'MUST_NOT_RUN',agent:'scout',readHistory:false}))
        return reply(invoke('attachments',{turn:0}))
      }
      assert(last.content.startsWith('{'),last.content.slice(0,600))
      const value=JSON.parse(last.content)
      if(step===1){
        assert.equal(value.files.length,2,JSON.stringify(value))
        return reply(invoke('dispatch',{sessionId:target,message:marker,name:'DirectProbe',readHistory:false,
          citations:[{turn:0,quote:true,files:[1,2]}]}))
      }
      if(step===2){
        assert.equal(value.status,'running',JSON.stringify(value))
        assert(value.agentId&&value.jobId,JSON.stringify(value))
        assert.equal(value.subscribed,true)
        const list=async id=>(await bridge.rpc({id,cmd:{type:'get_subagents'}})).subagents
        await until('child started',()=>child>0,8000)
        const roster=await list(target)
        assert(roster.some(a=>a.id===value.agentId),JSON.stringify({value,roster}))
        assert.equal((await list(source)).length,0)
        gate.resolve()
        return reply(invoke('wait',{ticket:value.ticket,waitSeconds:15,listen:false}))
      }
      if(step===3){
        assert.equal(value.status,'completed',JSON.stringify(value))
        assert.match(value.reply,/TASK_RESULT_3729/)
        done=true
        return reply(text('SOURCE_DONE'))
      }
      assert.equal(value.status,'failed',JSON.stringify(value))
      assert.match(value.error,/策略|不允许/)
      denied=true
      return reply(text('DENIED_DONE'))
    }catch(e){error??=e;gate.resolve();res.writeHead(400);res.end()}
  })
  try{
    server.listen(0,'127.0.0.1');await once(server,'listening')
    for(const key of Object.keys(process.env))if(!/^(SystemRoot|WINDIR|COMSPEC|PATH|PATHEXT)$/i.test(key))delete process.env[key]
    profile(base,cwd,dataDir,server.address().port,true)
    Object.assign(process.env,{APPDATA:base,LOCALAPPDATA:base,FORGE_PRIVATE_ROOT:base,TEMP:base,TMP:base,OMP_DAEMON_DIR:path.join(base,'daemon'),HTTP_PROXY:'http://127.0.0.1:1',HTTPS_PROXY:'http://127.0.0.1:1'})
    const agent=process.env.PI_CODING_AGENT_DIR, catalog=path.join(agent,'models.yml'), config=path.join(agent,'config.yml')
    const models=JSON.parse(fs.readFileSync(catalog,'utf8')),settings=JSON.parse(fs.readFileSync(config,'utf8'))
    for(const model of models.providers['demo-local'].models)model.input.push('image')
    settings.models={offline:true};settings.advisor={enabled:false}
    fs.writeFileSync(catalog,JSON.stringify(models));fs.writeFileSync(config,JSON.stringify(settings));fs.writeFileSync(file,sample)
    bridge=require('./omp.cjs')({broadcast:({frame})=>{
      if(frame?.message?.isError||frame?.message?.errorMessage||frame?.type==='extension_ui_request')diagnostics.push(JSON.stringify(frame).slice(0,400))
    },ompPath,dataDir,modes:new Map()})
    const scopes=require('./scopes.cjs')({dataDir,broadcast(){}})
    scopes.scopeUpdate({scope:'global',patch:{approvalMode:'yolo'}})
    scopes.scopeUpdate({scope:'session',id:target,cwd,patch:{subagentModel:'demo-local/demo-worker'}})
    await Promise.all([source,target].map(id=>bridge.connect({id,cwd})))
    const rpc=(id,type,args)=>bridge.rpc({id,cmd:{type,...args}})
    async function settled(finished){
      await until('dispatch '+step,async()=>{
        if(error)throw error
        return finished() && (await rpc(source,'get_state')).isSettled
      },24000)
    }
    await rpc(source,'prompt',{message:`${quote} ${target}\n@"${file}"`,images:[{type:'image',mimeType:'image/png',data:png}]})
    await settled(()=>done)
    assert.equal(child,1)
    const scope={scope:'session',id:target,sid:target,cwd}
    const {config:before}=await bridge.fuseSettings(scope)
    await bridge.fuseSettings({...scope,save:{...before,enabled:true,strategy:'solo'}})
    await rpc(source,'prompt',{message:'BLOCKED_TASK '+target})
    await settled(()=>denied)
    assert.equal(child,1);assert.ifError(error)
    console.log('Direct task OK: selected quote, text and image reached target worker, parent stayed idle, one ticket result, solo denied')
  }catch(e){console.error({step,child,requests,diagnostics});throw error||e}
  finally{
    gate.resolve();server.close();server.closeAllConnections()
    try{
      if(bridge){
        for(const w of await bridge.workers())if(w.busy)await bridge.rpc({id:w.id,cmd:{type:'abort'}})
        await until('cleanup',async()=>!(await bridge.workers()).some(w=>w.busy),5000)
        for(const w of await bridge.workers())await bridge.release({id:w.id})
      }
    }finally{process.chdir(original);await fs.promises.rm(base,{recursive:true,force:true,maxRetries:8,retryDelay:150})}
  }
}
main().catch(error=>{console.error(error);process.exitCode=1})
