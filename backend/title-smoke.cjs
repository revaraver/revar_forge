'use strict'
// Installed private daemon and native OMP. Both routes terminate on loopback.
const fs=require('node:fs'),os=require('node:os'),path=require('node:path'),http=require('node:http')
const {once}=require('node:events'),assert=require('node:assert/strict')
const {privateProfile,openDaemon,until}=require('./empty-chat-smoke.cjs')
const {respond,text,tools,call:toolCall}=require('./fuse-smoke.cjs')

async function test(){
  const original=process.cwd(),base=fs.mkdtempSync(path.join(os.tmpdir(),'forge-naming-'))
  const cwd=path.join(base,'work'),data=path.join(base,'data'),model='demo-local/demo-worker'
  const topic='你好，请帮我找出项目树下的空对话为什么会在重开时消失',title='项目树空对话持久化排查'
  const manual='我的手动标题',gates=[Promise.withResolvers(),Promise.withResolvers()]
  const taskTitle='验证嵌套项目的归属',dispatch='新开对话，核对项目归属给我回报'
  let daemon,requests=0,main=0,error,createdId
  const followed=[]
  const server=http.createServer(async(req,res)=>{
    if(req.method!=='POST')return res.writeHead(404).end()
    try{
      req.setEncoding('utf8')
      let raw=''
      for await(const chunk of req)raw+=chunk
      const body=JSON.parse(raw)
      if(!body.tools?.length && ['demo-root','demo-captain'].includes(body.model)){
        assert.equal(body.messages.at(-1).content,topic)
        followed.push(body.model)
        return respond(res,body,text(body.model==='demo-captain'?'随对话生成':'切换后的建议'))
      }
      if(body.model==='demo-root'||body.model==='demo-captain'){
        assert(body.tools?.length)
        const context=JSON.stringify(body.messages)
        assert(context.includes(path.resolve(__dirname,'..').replaceAll('\\','/')+'，与对话工作目录无关'),
          `missing Forge source guide on ${main+1}, tools=${body.tools.length}`)
        assert.equal(context.split('npm run build 同步独立版').length,2)
        main++
        const last=body.messages.at(-1)
        if(last.role==='tool'){
          const receipt=JSON.parse(last.content)
          assert.equal(receipt.status,'sent',receipt.error)
          assert.equal(receipt.created,true)
          createdId=receipt.sessionId
        }else if(JSON.stringify(last).includes(dispatch)){
          const tool=body.tools.find(t=>t.function.name==='forge_chat')
          assert.match(tool.function.description,/必须同时填写 title/)
          return respond(res,body,tools(toolCall('dispatch','forge_chat',{action:'create',title:taskTitle,message:'请分析项目文件夹的层级',listen:false})))
        }
        return respond(res,body,text('本地回复'))
      }
      assert.equal(body.model,'demo-worker')
      assert(!body.tools?.length)
      assert.equal(body.messages.at(-1).content,topic)
      const gate=gates[requests++]
      if(gate)await gate.promise
      respond(res,body,text(gate?title:'新建议'))
    }catch(e){error=e;res.writeHead(400).end()}
  })
  try{
    server.listen(0,'127.0.0.1');await once(server,'listening')
    privateProfile(base,cwd,data,server.address().port)
    daemon=await openDaemon(data,()=>{})
    const call=async(...args)=>{
      try{return await daemon.call(...args)}catch(e){
        const status=await daemon.call('conversationStorageStatus')
        throw Error(`${args[0]} ${e.message} ${status.error||''}`)
      }
    }
    assert.equal((await call('titleSettings')).enabled,false)
    const {projectId}=await call('projectEdit',{action:'create',cwd,name:'命名测试'})
    const create=async()=>{
      const {id}=await call('createEmptyConversation',{cwd,projectId})
      await call('connect',{id,sid:id,cwd})
      return id
    }
    const rpc=(id,type,fields={})=>call('rpc',{id,cmd:{type,...fields}})
    const send=async(id,message=topic,expectedModel='demo-root')=>{
      const before=main
      await call('rpc',{id,titleText:message,cmd:{type:'prompt',message:message+'\n\n仅发送路径\nC:/private.png'}})
      await until('main model settled',async()=>{
        if(error)throw error
        return main>before&&!(await call('workers')).find(w=>w.id===id).busy
      })
      assert.equal((await rpc(id,'get_state')).model.id,expectedModel)
    }
    const row=async id=>(await call('history')).find(w=>w.id===id)
    const a=await create()
    await send(a)
    assert.equal((await row(a)).title,'新对话')
    await call('release',{id:a})
    await call('titleSettings',{enabled:true,model})
    await call('connect',{id:a,sid:a,cwd});await send(a)
    assert.equal(requests,0)
    await call('release',{id:a})
    const b=await create()
    await send(b,'你好')
    assert.equal(requests,0)
    await send(b)
    await until('async title request',()=>requests===1,4000)
    assert(!(await rpc(b,'get_state')).sessionName)
    gates[0].resolve()
    await until('live automatic title',async()=> (await call('workers')).find(w=>w.id===b)?.title===title,6000)
    assert.equal((await rpc(b,'get_state')).sessionName,title)
    await call('release',{id:b})
    const c=await create()
    await send(c)
    await until('second title request',()=>requests===2,4000)
    await rpc(c,'set_session_name',{name:manual})
    gates[1].resolve()
    await send(c,'继续修复')
    assert.equal(requests,2)
    await call('release',{id:c})
    const state=await call('refreshConversationStorage')
    assert.equal(state.pending,0,state.error)
    await daemon.close();daemon=await openDaemon(data,()=>{})
    assert.deepEqual(await call('titleSettings'),{enabled:true,model})
    assert.equal((await row(b)).title,title)
    assert.equal((await row(c)).title,manual)
    await call('connect',{id:b,sid:b,cwd})
    assert.equal(await call('suggestTitle',{id:b,sid:b}),'新建议')
    assert.equal(requests,3)
    assert.equal((await rpc(b,'get_state')).sessionName,title)
    await call('release',{id:b})
    await call('connect',{id:c,sid:c,cwd})
    await send(c,dispatch)
    assert.ok(createdId)
    await until('new task completed',async()=>{
      if(error)throw error
      const w=(await call('workers')).find(w=>w.sid===createdId)
      return w&&!w.busy&&(await rpc(createdId,'get_messages')).messages.some(m=>m.role==='assistant')
    })
    assert.equal((await rpc(createdId,'get_state')).sessionName,taskTitle)
    await call('release',{id:createdId})
    await call('release',{id:c})
    await daemon.close();daemon=await openDaemon(data,()=>{})
    assert.equal((await row(createdId)).title,taskTitle)
    await call('connect',{id:createdId,sid:createdId,cwd})
    await send(createdId,'我自己的第一句话，请继续检查子项目归属')
    assert.equal((await rpc(createdId,'get_state')).sessionName,taskTitle)
    assert.equal(requests,3,'a named task must not call the separate title model')
    await call('release',{id:createdId})
    console.log('AI-created title persisted through restart and the first human prompt without another naming request')
    console.log('Automatic title, offline history, concurrent manual rename, preview and SQLite restart passed')
    assert.deepEqual(followed,[])
    const follow={enabled:true,model,followCurrent:true}
    await call('titleSettings',follow)
    await daemon.close();daemon=await openDaemon(data,()=>{})
    assert.deepEqual(await call('titleSettings'),follow)
    const d=await create()
    await rpc(d,'set_model',{provider:'demo-local',modelId:'demo-captain'})
    await send(d,'你好','demo-captain')
    assert.deepEqual(followed,[])
    await send(d,topic,'demo-captain')
    await until('automatic title on current model',async()=>{
      if(error)throw error
      return (await rpc(d,'get_state')).sessionName==='随对话生成'
    },6000)
    assert.deepEqual(followed,['demo-captain'])
    await rpc(d,'set_model',{provider:'demo-local',modelId:'demo-root'})
    assert.equal(await call('suggestTitle',{id:d,sid:d}),'切换后的建议')
    assert.deepEqual(followed,['demo-captain','demo-root'])
    assert.equal((await rpc(d,'get_state')).sessionName,'随对话生成')
    assert.equal(requests,3,'following must not call the fixed route')
    await call('release',{id:d})
    console.log('Followed live model through restart, greeting, auto title and switch for preview:',followed)
  }catch(e){throw error||e}
  finally{
    for(const gate of gates)gate.resolve()
    try{await daemon?.close()}finally{
      server.close();server.closeAllConnections();process.chdir(original)
      await fs.promises.rm(base,{recursive:true,force:true,maxRetries:10,retryDelay:200})
    }
  }
}
test().catch(e=>{console.error(String(e.stack).slice(0,900));process.exitCode=1})
