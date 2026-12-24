'use strict'
// Disconnect a real disposable OMP during a loopback stream. Inject just the
// overflow diagnostic and exit status instead of flooding a real RPC pipe.
const fs=require('node:fs'),os=require('node:os'),path=require('node:path'),http=require('node:http')
const {randomUUID}=require('node:crypto'),{once}=require('node:events'),cp=require('node:child_process')
const assert=require('node:assert/strict'),{profile,respond,text,tools,call}=require('./fuse-smoke.cjs')
const withTool=process.argv.includes('--tool'),expected=withTool?3:2
const wait=ms=>new Promise(resolve=>setTimeout(resolve,ms))
async function test(){
  const original=process.cwd(),base=fs.mkdtempSync(path.join(os.tmpdir(),'forge-overflow-')),dataDir=path.join(base,'data'),cwd=path.join(base,'project')
  const events=[],requests=[],children=[]
  const server=http.createServer(async(req,res)=>{
    if(req.method!=='POST'){res.writeHead(404);return res.end()}
    let input='';for await(const bytes of req)input+=bytes
    const body=JSON.parse(input);requests.push(body)
    if(withTool&&requests.length===1)return respond(res,body,tools(call('call_probe','read',{path:'probe.txt'})))
    if(requests.length===expected)return respond(res,body,text('CONTINUED_OK'))
    res.writeHead(200,{'Content-Type':'text/event-stream'})
    res.write('data: '+JSON.stringify({id:'partial',model:body.model,object:'chat.completion.chunk',choices:[{index:0,delta:text('PARTIAL_OK'),finish_reason:null}]})+'\n\n')
  })
  let bridge
  const spawn=cp.spawn
  try{
    server.listen(0,'127.0.0.1');await once(server,'listening');profile(base,cwd,dataDir,server.address().port)
    fs.writeFileSync(path.join(cwd,'probe.txt'),'TOOL_RESULT_BEFORE_EXIT')
    cp.spawn=(file,args,opts)=>{
      const child=spawn(file,args,opts)
      if(args.includes('rpc-ui'))children.push(child)
      return child
    }
    bridge=require('./omp.cjs')({broadcast:e=>events.push(e),dataDir,ompPath:process.env.FORGE_OMP,modes:new Map()})
    cp.spawn=spawn
    const id=randomUUID(),{sid}=await bridge.connect({id,cwd})
    const until=async predicate=>{
      const end=Date.now()+20000
      while(Date.now()<end){if(events.some(predicate))return;await wait(40)}
      throw Error('Timed out: '+events.slice(-14).map(e=>e.frame?.state?.message||e.frame?.type||e.error||e.type).join(', '))
    }
    await bridge.rpc({id,cmd:{type:'prompt',message:'UNIQUE_QUESTION'}})
    await until(e=>e.frame?.type==='message_update'&&e.frame.message?.content?.some(b=>b.text==='PARTIAL_OK'))
    const [child]=children,now=new Date(),pid=child.pid
    assert.equal(children.length,1)
    const day=new Date(+now-now.getTimezoneOffset()*60000).toISOString().slice(0,10)
    const file=path.join(base,'.omp','logs',`omp.${day}.${pid}.log`)
    fs.mkdirSync(path.dirname(file),{recursive:true})
    const diagnostic={pid,timestamp:now.toISOString(),message:'RPC output delivery failed',error:'Error: RPC output spool limit of 134217728 undelivered bytes exceeded'}
    fs.appendFileSync(file,'\n'+JSON.stringify(diagnostic)+'\n')
    const emit=child.emit
    child.emit=function(event,...args){if(event==='close')args[0]=1;return emit.call(this,event,...args)}
    child.stdin.end()
    await until(e=>e.type==='reload')
    const [worker]=await bridge.workers()
    assert.equal(worker.sid,sid);assert.notEqual(worker.pid,pid)
    const snapshot=await bridge.connect({id,cwd,sid})
    assert.equal(snapshot.messages.filter(m=>m.stopReason==='aborted'&&m.content[0]?.text==='PARTIAL_OK').length,1)
    if(withTool){
      assert.equal(snapshot.recovery.busy,false)
      assert(snapshot.recovery.confirm)
      assert.equal(requests.length,2)
      const cmd={type:'forge_resume_interrupted',token:snapshot.recovery.confirm}
      await bridge.rpc({id,cmd})
      await assert.rejects(bridge.rpc({id,cmd}),/状态已变化/)
    }
    assert(events.some(e=>e.frame?.state?.message?.includes('准备续写')))
    await until(e=>e.frame?.type==='session_settled'&&requests.length===expected)
    assert.equal(children.length,2);assert.equal(requests.length,expected)
    const wire=JSON.stringify(requests.at(-1).messages)
    for(const key of ['UNIQUE_QUESTION','PARTIAL_OK'])assert.equal(wire.split(key).length-1,1)
    assert(events.some(e=>e.frame?.message?.content?.some?.(b=>b.text==='CONTINUED_OK')))
    if(withTool)assert.equal(wire.split('TOOL_RESULT_BEFORE_EXIT').length-1,1)
    console.log('Overflow recovery OK: same session, new OMP, one continuation without user replay, confirmation:',withTool)
  }finally{
    cp.spawn=spawn
    if(bridge)for(const w of await bridge.workers()){
      if(w.busy)await bridge.rpc({id:w.id,cmd:{type:'abort'}}).catch(()=>{})
      await bridge.release({id:w.id,expected:w,interrupt:true}).catch(()=>{})
    }
    server.close();server.closeAllConnections();process.chdir(original)
    await fs.promises.rm(base,{recursive:true,force:true,maxRetries:5,retryDelay:100})
  }
}
test().catch(e=>{console.error(e);process.exitCode=1})
