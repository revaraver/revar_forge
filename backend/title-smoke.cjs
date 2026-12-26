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
  const short='先说两句',rootTopic='检查项目树的拖动排序',leafTopic='检查三级项目里的会话归属'
  const replies=new Map([[short,'SKIP'],[rootTopic,'项目树拖动排序'],[leafTopic,'三级项目会话归属'],[topic,'新建议']])
  let daemon,main=0,error,createdId
  const followed=[],requests=[],fixed={enabled:true,model,thinkingLevel:'high'}
  const server=http.createServer(async(req,res)=>{
    if(req.method!=='POST')return res.writeHead(404).end()
    try{
      req.setEncoding('utf8')
      let raw=''
      for await(const chunk of req)raw+=chunk
      const body=JSON.parse(raw)
      if(!body.tools?.length && ['demo-root','demo-captain'].includes(body.model)){
        assert.equal(body.messages.at(-1).content,topic)
        followed.push([body.model,body.reasoning_effort])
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
      assert.equal(body.reasoning_effort,fixed.thinkingLevel)
      assert(!body.tools?.length)
      const input=body.messages.at(-1).content,gate=gates[requests.length]
      requests.push(input)
      if(gate){
        assert.equal(input,topic)
        await gate.promise
      }else assert(replies.has(input),`Unexpected title input: ${input}`)
      respond(res,body,text(gate?title:replies.get(input)))
    }catch(e){error=e;res.writeHead(400).end()}
  })
  try{
    server.listen(0,'127.0.0.1');await once(server,'listening')
    privateProfile(base,cwd,data,server.address().port)
    const catalog=path.join(base,'home','.omp','agent','models.yml'),models=JSON.parse(fs.readFileSync(catalog,'utf8'))
    const provider=models.providers['demo-local']
    provider.compat={thinkingFormat:'openai',supportsReasoningEffort:true}
    for(const entry of provider.models){
      entry.reasoning=true
      entry.thinking={mode:'effort',efforts:['low','high']}
    }
    fs.writeFileSync(catalog,JSON.stringify(models))
    daemon=await openDaemon(data,()=>{})
    const call=async(...args)=>{
      try{return await daemon.call(...args)}catch(e){
        const status=await daemon.call('conversationStorageStatus')
        throw Error(`${args[0]} ${e.message} ${status.error||''}`)
      }
    }
    assert.equal((await call('titleSettings')).enabled,false)
    const {projectId}=await call('projectEdit',{action:'create',cwd,name:'命名测试'})
    const {projectId:child}=await call('projectEdit',{action:'create',parentId:projectId,name:'二级'})
    const {projectId:leaf}=await call('projectEdit',{action:'create',parentId:child,name:'三级'})
    const connect=id=>call('connect',{id,sid:id,cwd})
    const create=async(parent=projectId)=>{
      const {id}=await call('createEmptyConversation',{cwd,projectId:parent})
      await connect(id)
      return id
    }
    const reconnect=async(id,parent)=>{
      await call('release',{id})
      await connect(id)
      assert.equal((await call('scopeGet',{id,cwd})).projectId,parent)
      assert(!(await rpc(id,'get_state')).sessionName)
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
    const checkTitle=async(id,expected)=>{
      await until(`live automatic title ${expected}`,async()=>{
        if(error)throw error
        return (await call('workers')).find(w=>w.id===id)?.title===expected
      },6000)
      assert.equal((await rpc(id,'get_state')).sessionName,expected)
    }
    const afterSkip=async(parent,message,resume)=>{
      const id=await create(parent),before=requests.length
      await send(id,short)
      // A settled main turn alone does not mean the worker has received SKIP.
      await until('SKIP response accounted',async()=>{
        if(error)throw error
        return (await rpc(id,'get_entries')).entries.some(e=>e.type==='model_usage'&&e.purpose==='title')
      },6000)
      assert.deepEqual(requests.slice(before),[short])
      const reply=(await rpc(id,'get_messages')).messages.findLast(m=>m.role==='assistant')
      assert.equal(reply?.stopReason,'stop',reply?.errorMessage)
      assert(reply.content.some(part=>part.type==='text'&&part.text==='本地回复'))
      assert(!(await rpc(id,'get_state')).sessionName)
      if(resume)await reconnect(id,parent)
      await send(id,message)
      await checkTitle(id,replies.get(message))
      assert.deepEqual(requests.slice(before),[short,message])
      await call('release',{id})
      return id
    }
    const a=await create()
    await send(a)
    assert.equal((await row(a)).title,'新对话')
    await call('release',{id:a})
    await call('titleSettings',fixed)
    await connect(a);await send(a)
    assert.deepEqual(requests,[])
    await call('release',{id:a})
    const b=await create(child)
    await send(b,'你好吗')
    assert.deepEqual(requests,[])
    await reconnect(b,child)
    await send(b)
    await until('async title request',()=>requests.length===1,4000)
    assert(!(await rpc(b,'get_state')).sessionName)
    gates[0].resolve()
    await checkTitle(b,title)
    await call('release',{id:b})
    const c=await create()
    await send(c,'你好')
    assert.deepEqual(requests,[topic])
    await send(c)
    await until('second title request',()=>requests.length===2,4000)
    await rpc(c,'set_session_name',{name:manual})
    gates[1].resolve()
    await send(c,'继续修复')
    assert.deepEqual(requests,[topic,topic])
    await call('release',{id:c})
    const rootId=await afterSkip(projectId,rootTopic,false)
    const leafId=await afterSkip(leaf,leafTopic,true)
    const state=await call('refreshConversationStorage')
    assert.equal(state.pending,0,state.error)
    await daemon.close();daemon=await openDaemon(data,()=>{})
    assert.deepEqual(await call('titleSettings'),fixed)
    const {nodes,members}=await call('projectTree')
    assert.equal(nodes.find(n=>n.id===child)?.parentId,projectId)
    assert.equal(nodes.find(n=>n.id===leaf)?.parentId,child)
    const history=await call('history')
    for(const [id,parent,expected] of [
      [rootId,projectId,replies.get(rootTopic)],[b,child,title],
      [leafId,leaf,replies.get(leafTopic)],[c,projectId,manual]
    ]){
      assert.equal(members['sid:'+id],parent)
      assert.equal(history.find(w=>w.id===id)?.title,expected)
    }
    console.log('Three project levels retained titles and membership after restart, including SKIP retries live and after reconnect')
    await connect(b)
    assert.equal(await call('suggestTitle',{id:b,sid:b}),'新建议')
    assert.deepEqual(requests,[topic,topic,short,rootTopic,short,leafTopic,topic])
    const fixedRequests=requests.length
    await call('titleSettings',{...fixed,thinkingLevel:'max'})
    await assert.rejects(call('suggestTitle',{id:b,sid:b}),/命名模型.*不支持.*max/)
    await call('titleSettings',fixed)
    assert.equal((await rpc(b,'get_state')).sessionName,title)
    await call('release',{id:b})
    await connect(c)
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
    await connect(createdId)
    await send(createdId,'我自己的第一句话，请继续检查子项目归属')
    assert.equal((await rpc(createdId,'get_state')).sessionName,taskTitle)
    assert.equal(requests.length,fixedRequests,'a named task must not call the separate title model')
    await call('release',{id:createdId})
    console.log('AI-created title persisted through restart and the first human prompt without another naming request')
    console.log('Automatic title, offline history, concurrent manual rename, preview and SQLite restart passed')
    assert.deepEqual(followed,[])
    const follow={...fixed,followCurrent:true}
    await call('titleSettings',follow)
    await daemon.close();daemon=await openDaemon(data,()=>{})
    assert.deepEqual(await call('titleSettings'),follow)
    const d=await create()
    await rpc(d,'set_model',{provider:'demo-local',modelId:'demo-captain'})
    await rpc(d,'set_thinking_level',{level:'low'})
    await send(d,'你好','demo-captain')
    assert.deepEqual(followed,[])
    await send(d,topic,'demo-captain')
    await until('automatic title on current model',async()=>{
      if(error)throw error
      return (await rpc(d,'get_state')).sessionName==='随对话生成'
    },6000)
    assert.deepEqual(followed,[['demo-captain','low']])
    await rpc(d,'set_model',{provider:'demo-local',modelId:'demo-root'})
    await rpc(d,'set_thinking_level',{level:'high'})
    assert.equal(await call('suggestTitle',{id:d,sid:d}),'切换后的建议')
    assert.deepEqual(followed,[['demo-captain','low'],['demo-root','high']])
    assert.equal((await rpc(d,'get_state')).sessionName,'随对话生成')
    assert.equal(requests.length,fixedRequests,'following must not call the fixed route')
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
