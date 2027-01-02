// Offline integration check. Uses the installed OMP with a disposable profile
// and a loopback provider, both directly and via the desktop's worker bridge.
const fs = require('node:fs'), path = require('node:path'), os = require('node:os')
const {randomUUID} = require('node:crypto')
const {once} = require('node:events')
const {spawn} = require('node:child_process')
const http = require('node:http'), assert = require('node:assert/strict')
const exe = process.env.FORGE_OMP || path.join(process.env.LOCALAPPDATA,'omp','omp.exe')
const base = fs.mkdtempSync(path.join(os.tmpdir(),'forge-compact-'))
const dataDir = path.join(base,'data'), agent = path.join(base,'.omp','agent'), cwd = path.join(base,'project')
const bucket = path.join(agent,'sessions','-project'), ext = path.join(agent,'extensions')
const installed = path.join(os.homedir(),'.omp','agent','extensions','forge-compaction.ts')
for (const dir of [dataDir,cwd,bucket,ext]) fs.mkdirSync(dir,{recursive:true})
const {buildSync} = require('esbuild')
const bundle = buildSync({entryPoints:[path.join(__dirname,'forge-compaction.ts')],platform:'node',format:'esm',external:['@oh-my-pi/*'],bundle:true,write:false}).outputFiles[0].text
if (process.argv.includes('--installed')) assert.equal(fs.readFileSync(installed,'utf8'),bundle)
fs.writeFileSync(path.join(ext,'forge-compaction.ts'),bundle)
const original=process.cwd()
for(const key of Object.keys(process.env)) {
  if(!/^(SystemRoot|WINDIR|ComSpec|PATH|PATHEXT)$/i.test(key)) delete process.env[key]
}
Object.assign(process.env,{HOME:base,USERPROFILE:base,APPDATA:base,LOCALAPPDATA:base,TEMP:base,TMP:base,
  PI_CONFIG_DIR:'.omp',PI_CODING_AGENT_DIR:agent,ANTIGRAVITY_GEMINI_DIR:path.join(base,'.gemini'),OMP_DAEMON_DIR:path.join(base,'daemon'),
  FORGE_PRIVATE_ROOT:base,FORGE_NODE:process.execPath,FORGE_DATA:dataDir,FORGE_OMP:exe,NODE_OPTIONS:'',
  NO_PROXY:'127.0.0.1,localhost',HTTP_PROXY:'http://127.0.0.1:1',HTTPS_PROXY:'http://127.0.0.1:1'})
process.chdir(cwd) // The bridge's session lease probe inherits the parent directory.
const title = '## P0 长期硬约束与未完成目标'
const keep = '- [P001][用户已确认] 保持灰色边框'
const summary = (p0,progress='已检查') => `${title}\n${p0}\n\n## 当前进展与决策\n${progress}\n## 续接所需信息\n示例\n## 下一步\n继续检查`
const selected = summary(keep,'当前边框检查 CURRENT_BORDER')
const milestones=Array.from({length:32},(_,i)=>{
  const id='P'+String(i+2).padStart(3,'0')
  return {rule:'- ['+id+'][用户已确认] 修复界面 LAYER_'+id+' '+('保留原有交互细节'.repeat(10)),proof:'- '+id+' [已执行，待用户确认] UI 验证通过 PROOF_'+id}
})
const inventory='- P0长期 P001 '+milestones.map(m=>m.rule.slice(3,7)).join(' ')
const previousBig=summary([keep,...milestones.map(m=>m.rule)].join('\n'),[inventory,'- P001 [已执行，待用户确认] 旧边框记录 PROOF_P001',...milestones.map(m=>m.proof)].join('\n'))
// Distinct lines keep the provider's repetition detector out of this test.
const longReply=Array.from({length:1100},(_,i)=>`File ${i}: observed ${i*17} bytes, position ${i*997}.`).join('\n')
let requests = [], mode = 'manual', storage
const server = http.createServer(async (req,res)=>{
  if(req.method==='GET' && req.url==='/v1/models' && mode==='gateway-restore') {
    return res.writeHead(200,{'Content-Type':'application/json'}).end(JSON.stringify({data:[
      {id:'group/main',context_window:128000,max_output_tokens:32768},
      {id:'opencode-go/deepseek-v4.1-flash',context_window:128000,max_output_tokens:32768}
    ]}))
  }
  if(req.method!=='POST'){res.writeHead(404);res.end();return}
  req.setEncoding('utf8')
  let input='';for await(const chunk of req)input+=chunk
  const body=JSON.parse(input), max=body.max_tokens ?? body.max_completion_tokens
  if(req.url==='/v1/responses'){
    requests.push({kind:'other',model:body.model,body})
    const done={promise:Promise.resolve()}
    return require('./summary-wire-smoke.cjs').respond(res,()=>{},{deltas:[done,done],end:done})
  }
  const encoded=JSON.stringify(body.messages||[])
  const kind=encoded.includes('目标篇幅不超过')?'main':max===512?'short':max===8192?'prefix':'other'
  const text=kind==='main'?(mode==='omit'?summary('无','检查已结束 BORDER_DONE'):selected):mode==='retention-fill'&&kind==='other'?longReply:'测试完成'
  const routed=body.messages.some(m=>['system','developer'].includes(m.role)&&JSON.stringify(m.content).includes('Summarize user–AI coding-assistant conversations'))
  requests.push({kind,model:body.model,max,routed,effort:body.reasoning_effort,hasRule:encoded.includes(keep),prior:encoded.indexOf('<previous-summary>'),conversation:encoded.indexOf('<conversation>'),
    oldRule:/LAYER_P\d+/.test(encoded),oldProof:/PROOF_P\d+/.test(encoded),selected:encoded.includes('CURRENT_BORDER'),done:encoded.includes('BORDER_DONE'),
    copies:encoded.split(keep).length-1,index:encoded.includes('冷档索引'),hasHeading:encoded.includes(title),budget:encoded.match(/目标篇幅不超过 (\d+)/)?.[1],
    inventory:encoded.includes(inventory),review:/P001 → #\d+/.test(encoded),
    selection:kind==='main' && /筛选[^。]*仍需/.test(encoded) && /未列出[^。]*历史/.test(encoded) && /沿用编号和原文/.test(encoded)})
  if(mode.startsWith('retention'))requests.at(-1).wire=encoded
  console.log(mode,kind,body.model,'max',max,'P0',encoded.includes(keep),'target',requests.at(-1).budget)
  const response={id:'chatcmpl-test',model:body.model,created:Math.floor(Date.now()/1000),object:'chat.completion.chunk'}
  const finish_reason=mode==='length'&&kind==='main'?'length':'stop'
  const usage={prompt_tokens:120,completion_tokens:40,total_tokens:160}
  if(!body.stream){res.setHeader('Content-Type','application/json');res.end(JSON.stringify({...response,choices:[{index:0,message:{role:'assistant',content:text},finish_reason}],usage}));return}
  res.writeHead(200,{'Content-Type':'text/event-stream'})
  for (const part of [{choices:[{index:0,delta:{role:'assistant',content:text},finish_reason:null}]},{choices:[{index:0,delta:{},finish_reason}],usage}])res.write('data: '+JSON.stringify({...response,...part})+'\n\n')
  res.end('data: [DONE]\n\n')
})
function fixture(auto,previous=false,{turns,keepRecentTokens=1400,threshold=auto?12000:100000}={}) {
  const input=auto ? threshold+5000 : 17000
  fs.mkdirSync(bucket,{recursive:true})
  const sid=randomUUID(),stamp=new Date(Date.now()-60000).toISOString()
  const entries=[{type:'session',version:3,id:sid,cwd,timestamp:stamp,title:'离线压缩检查'}]
  let parentId=null
  function add(row){const id=entries.length.toString(16).padStart(8,'0');entries.push({id,parentId,timestamp:new Date(Date.now()-50000+entries.length*100).toISOString(),...row});parentId=id}
  if(previous){
    add({type:'message',message:{role:'user',content:'保持灰色边框',timestamp:Date.now()-51000}})
    add({type:'compaction',method:'soft',summary:previous==='large'?previousBig:summary(keep),firstKeptEntryId:parentId,tokensBefore:4500,
      preserveData:{forgeCompaction:{version:1,cap:12000},otherExtension:{keep:true}}})
  }
  for(let i=0;i<(turns?.length??12);i++){
    const time=Date.now()-30000+i*100
    const [content,text]=turns?.[i]??[`任务 ${i} 保持灰色边框 `+'alpha beta gamma delta '.repeat(350),'完成 '+i]
    add({type:'message',message:{role:'user',content,timestamp:time}})
    add({type:'message',message:{role:'assistant',content:[{type:'text',text}],provider:'demo-local',model:'demo',api:'openai-completions',timestamp:time+10,stopReason:'stop',usage:{input,output:10,totalTokens:input+10,cacheRead:0,cacheWrite:0,cost:{input:0,output:0,cacheRead:0,cacheWrite:0,total:0}}}})
  }
  const file=path.join(bucket,stamp.replace(/[.:]/g,'-')+'_'+sid+'.jsonl')
  fs.writeFileSync(file,entries.map(e=>JSON.stringify(e)).join('\n')+'\n')
  fs.writeFileSync(path.join(agent,'config.yml'),`models: {offline: true}\nstartup: {checkUpdate: false}\nupdate: {auto: false}\nmarketplace: {autoUpdate: 'off'}\nmodelRoles:\n  default: demo-local/demo\ncompaction:\n  enabled: ${auto}\n  thresholdTokens: ${threshold}\n  methodOrder: [soft]\n  summaryMaxTokens: ${auto?12000:24576}\n  keepRecentTokens: ${keepRecentTokens}\n  idleEnabled: false\n  asyncEnabled: false\nretry:\n  enabled: false\n`)
  return {sid,file}
}
async function test(){
  server.listen(0,'127.0.0.1');await once(server,'listening')
  const models=['demo','demo-summary'].map(id=>({id,name:id,contextWindow:128000,maxTokens:32768,input:['text'],reasoning:false}))
  models.push({...models[0],id:'demo-responses',name:'demo-responses',api:'openai-responses'})
  models.push({...models[0],id:'demo-effort',name:'demo-effort',reasoning:true,thinking:{mode:'effort',efforts:['low','high']},
    compat:{thinkingFormat:'openai',supportsReasoningEffort:true,reasoningDisableMode:'none-effort'}})
  function writeModels(models){
    fs.writeFileSync(path.join(agent,'models.yml'),JSON.stringify({providers:{'demo-local':{api:'openai-completions',apiKey:'offline',baseUrl:`http://127.0.0.1:${server.address().port}/v1`,models}}}))
  }
  writeModels(models)
  const scopes=require('./scopes.cjs')({dataDir,broadcast(){}})
  const setOriginalTurns=originalTurns=>scopes.scopeUpdate({scope:'global',patch:{originalTurns}})
  function setCompaction(id,compactionModel,compactionThinkingLevel=null){
    scopes.scopeUpdate({scope:'session',id,cwd,patch:{compactionModel,compactionThinkingLevel}})
  }
  function expectSummaries(model){
    const summaries=requests.filter(r=>r.kind==='main'||r.kind==='short')
    assert.deepEqual(summaries.map(r=>[r.kind,r.model]),[['main',model],['short',model]],mode)
  }
  function expectFiltered(request,active){
    assert(request?.hasHeading,mode+' missing handoff')
    assert.equal(request.copies,active?1:0,mode+' selected P001')
    assert.equal(request.selected,active,mode+' current progress')
    assert.equal(request.done,!active,mode+' updated progress')
    assert(!request.oldRule && !request.oldProof && !request.inventory && !request.index,mode+' replayed old work')
  }
  function expectEfforts(level,short){
    for(const request of requests){
      if(request.kind==='main'||request.kind==='prefix')assert.equal(request.effort,level,`${mode} ${request.kind}`)
      if(request.kind==='short')assert.equal(request.effort,short,`${mode} display summary`)
    }
  }
  let settled,answered=false
  const {sid}=fixture(false,'large'),id=sid
  storage=require('./conversation-sync.cjs')({dataDir,sessionDir:path.dirname(bucket)})
  await storage.ready
  assert.equal(storage.status().mode,'sqlite',storage.status().error)
  const captured=[],notifications=[]
  const cards=require('./compactions.cjs')({dataDir,storage,call:(method,p)=>bridge[method](p),broadcast:e=>{
    if(e.type==='compactionContext')notifications.push(e)
    if(e.frame?.type==='notice')console.log(e.frame.message)
  }})
  const bridge=require('./omp.cjs')({ompPath:exe,dataDir,modes:new Map(),recordContext:(id,msg)=>{
    if(msg.snapshot && !msg.snapshot.preview)captured.push([msg.sid,msg.snapshot.entryId])
    return cards.recordContext(id,msg)
  },broadcast:e=>{
    cards.observe(e)
    if(e.frame?.type==='extension_ui_request'||e.frame?.type==='notice')console.log(e.frame.type,e.frame.message?.slice(0,180))
    if(e.frame?.type==='message_end' && e.frame.message?.role==='assistant')answered=true
    if(answered && (e.frame?.type==='session_settled'||e.frame?.type==='prompt_result'&&e.frame.sessionSettled))settled?.resolve()
  }})
  function session(id){
    const rpc=(type,fields={})=>bridge.rpc({id,cmd:{type,...fields}})
    // A prompt can emit both prompt_result and session_settled. Ignore late
    // notifications from the previous prompt until this reply has ended.
    async function prompt(message){
      answered=false
      settled=Promise.withResolvers()
      await rpc('prompt',{message})
      await settled.promise
      const state=await rpc('get_state')
      assert(state.isSettled && !state.isStreaming)
    }
    async function toggle(value){
      // Slash commands have no assistant message_end. Read state after the
      // bridge's asynchronous refresh before releasing or reusing the worker.
      await rpc('prompt',{message:'/forge-p0 原文 '+value})
      const state=await rpc('get_state')
      assert(state.isSettled && !state.isStreaming)
      assert.equal(requests.length,0,'local setting must not invoke the model')
    }
    return {rpc,prompt,toggle}
  }
  // This RPC shares the ordered extension pipe with the snapshot. The subsequent
  // database read is queued after the write, without any sleep or polling.
  async function snapshot(sid,entry){
    await bridge.contextBreakdown({id:sid})
    const query={id:sid,sid,entryId:entry.id}
    const value=await cards.compactionContext(query)
    assert(value?.payload,`missing first request for ${entry.id}, captured ${JSON.stringify(captured)}`)
    assert.equal(value.entryId,entry.id)
    const {instructions,messages}=value.payload
    const system=instructions ?? JSON.stringify(messages.filter(m=>['system','developer'].includes(m.role)))
    for(const rule of ['<forge-environment>','主动同时派给多个子代理']) {
      assert.equal(system.split(rule).length-1,1,`${mode} post-compaction system rule ${rule}`)
    }
    assert.equal(captured.filter(([s,e])=>s===sid && e===entry.id).length,1)
    assert(notifications.some(n=>n.sid===sid && n.entryId===entry.id))
    assert(!notifications.some(n=>n.snapshot || n.payload))
    const rows=(await cards.compactions({...query,readonly:true})).rows
    assert(rows.some(r=>r.nativeEntryId===entry.id && r.status==='done'),'live record lost its native ID')
    return value
  }
  if(process.argv.includes('--effort')) {
    for(const automatic of [false,true]) {
      const {sid}=fixture(automatic,false,{threshold:48000,turns:Array.from({length:4},(_,i)=>['继续 '+i,longReply])})
      mode=automatic?'effort-auto':'effort-manual';requests=[]
      setCompaction(sid,'demo-local/demo-effort','high')
      await bridge.connect({id:sid,sid,cwd})
      try {
        const {rpc,prompt}=session(sid)
        await rpc('set_model',{provider:'demo-local',modelId:'demo-effort'})
        await rpc('set_thinking_level',{level:'low'})
        if(!automatic)await rpc('compact')
        await prompt('确认主会话思考档位')
        expectSummaries('demo-effort')
        // FOMP launches the split prefix and history requests in parallel.
        assert(requests.some(r=>r.kind==='prefix'),mode)
        expectEfforts('high','none')
        assert.deepEqual(requests.filter(r=>r.kind==='other').map(r=>r.effort),['low'],mode)
      } finally {await bridge.release({id:sid})}
    }
    return
  }
  setCompaction(id,'demo-local/demo-effort','high')
  try {
    const connected=await bridge.connect({id,cwd,sid});console.log('desktop worker',connected.messages.length,connected.state.model?.id)
    const {rpc,prompt}=session(id)
    const commands=await rpc('get_available_commands')
    assert((commands.commands || commands).some(c=>c.name==='forge-p0'))
    mode='select'
    await rpc('compact')
    expectSummaries('demo-effort')
    expectEfforts('high','none')
    const entry=(await rpc('get_entries')).entries.filter(e=>e.type==='compaction').at(-1)
    console.log('saved',entry.method,entry.preserveData?.forgeCompaction,entry.summary.slice(0,38))
    assert.equal(entry.preserveData?.otherExtension?.keep,true)
    assert.equal(entry.preserveData?.forgeCompaction?.cap,24576)
    assert.equal(entry.preserveData.forgeCompaction.version,3)
    assert(entry.summary.includes(selected))
    const first=requests.find(r=>r.kind==='main')
    assert(first.conversation>=0 && first.prior>first.conversation && first.copies===1 && first.oldRule && first.oldProof,JSON.stringify(first))
    assert(!first.inventory && first.routed && first.max===24576 && first.budget==='4096',JSON.stringify(first))
    assert(first.selection,'compactor must select relevant records, keep IDs and wording, and leave omitted records in history')
    await bridge.release({id})
    await bridge.connect({id,cwd,sid})
    requests=[];mode='resume'
    await prompt('继续')
    expectFiltered(requests.find(r=>r.kind==='other'&&!r.routed),true)
    assert(requests.every(r=>r.model==='demo' && !r.effort),'fixed summary model or effort leaked into conversation')
    assert(!requests.some(r=>r.review))
    mode='new-decision';requests=[]
    await prompt('把 P001 的边框改成蓝色')
    const decision=requests.find(r=>r.kind==='other')
    expectFiltered(decision,true)
    assert(decision.review,'missing current-turn decision in the first model request')
    const firstSnapshot=await snapshot(sid,entry)
    assert.equal(firstSnapshot.model,'demo')
    assert(!JSON.stringify(firstSnapshot.payload).includes('把 P001 的边框改成蓝色'),'later prompt replaced the first')
    assert(firstSnapshot.payload.tools.length>0)
    for(let generation=2;generation<=3;generation++){
      for(let turn=0;turn<3;turn++){
        await prompt(`第 ${generation} 代第 ${turn} 轮 `+'one two three four '.repeat(600))
      }
      requests=[];mode='omit'
      if(generation===3){
        setCompaction(id,'parent')
        await bridge.release({id})
        await bridge.connect({id,cwd,sid})
      }
      await rpc('compact')
      expectSummaries(generation===2?'demo-effort':'demo')
      if(generation===2)expectEfforts('high','none')
      else expectEfforts(undefined,undefined)
      const main=requests.find(r=>r.kind==='main')
      expectFiltered(main,generation===2)
      assert(main.prior>main.conversation,JSON.stringify(main))
      if(generation===3)assert(!main.review,'previous decision index reached a later compaction')
      const latest=(await rpc('get_entries')).entries.filter(e=>e.type==='compaction').at(-1)
      assert.equal(latest.preserveData.forgeCompaction.version,3)
      assert(!latest.summary.includes(keep))
      requests=[];mode='resume-omitted'
      await prompt('检查新任务')
      const resumed=requests.find(r=>r.kind==='other')
      expectFiltered(resumed,false)
      assert(!resumed.review,'previous decision index reached a later turn')
    }
    console.log('Selection OK: v1 to v3, restart, 3 generations, no replay of omitted rules, proofs or decisions')
  }finally{await bridge.release({id}).catch(e=>console.log(e.message))}
  mode='retention';requests=[]
  const heading='历史原话摘录',early='保留早期原话 FORGE_EARLY_QUOTE',tail=n=>`当前轮次 FORGE_TAIL_${n}`
  // The middle reply fits the native 8K tail but not the 20% recent share.
  // It must reach the existing main summary when the cut advances.
  const middle='检查灰色边框 FORGE_MOVED_TO_SUMMARY'
  const retainedTurns=[[early,longReply],[middle,longReply.slice(0,9000)],[tail(1),'检查完毕']]
  const {sid:retained}=fixture(false,false,{keepRecentTokens:8192,turns:retainedTurns})
  await storage.checkpoint(true)
  await bridge.connect({id:retained,sid:retained,cwd})
  try {
    const {rpc,prompt,toggle}=session(retained)
    function expectRequests(...kinds){
      assert.deepEqual(requests.map(r=>r.kind),kinds,mode+' '+JSON.stringify(requests.map(r=>r.wire?.slice(-220))))
      return requests.splice(0)
    }
    await toggle('on')
    for(let generation=1;generation<=3;generation++){
      const enabled=generation<3
      // Generations 2 and 3 follow live changes in the same worker.
      if(generation>1)setOriginalTurns(enabled)
      await rpc('compact')
      // This session has no override, even though it shares the project.
      const current=generation===1?'demo':'demo-summary'
      expectSummaries(current)
      const [main,short]=expectRequests('main','short')
      assert(!main.wire.includes('<historical_excerpts>') && !short.wire.includes('<historical_excerpts>'),'excerpt leaked into summarization')
      assert.equal(main.wire.includes(early),generation===1,'early quote must only be summarized once')
      assert.equal(main.wire.includes(middle),generation===1,'displaced turn missing from main summary')
      assert(!main.wire.includes(tail(generation)),'active tail leaked into main summary')
      const entry=(await rpc('get_entries')).entries.filter(e=>e.type==='compaction').at(-1)
      const saved=JSON.stringify(entry)
      assert(!saved.includes(heading) && !saved.includes(early),'compaction journal persisted excerpt text')
      if(enabled){
        const retention=entry.preserveData?.forgeCompaction?.retention
        assert(Number.isFinite(retention?.budget) && retention.budget>0,'missing retention budget')
        assert(retention.budget+retention.kept<=retention.limit)
        assert(retention.limit<=8192 && retention.first===entry.firstKeptEntryId)
      } else assert.equal(entry.preserveData?.forgeCompaction?.retention,undefined)
      if(generation===1){
        // The default is still off. Resetting must leave this saved plan intact.
        await toggle('default')
        await bridge.release({id:retained})
        await bridge.connect({id:retained,sid:retained,cwd})
      }
      await bridge.contextBreakdown({id:retained})
      const preview=await cards.compactionContext({id:retained,sid:retained,entryId:entry.id})
      assert(preview?.preview && preview.payload.system && preview.payload.tools.length && preview.counts.total>0,'missing local preview')
      const projected=JSON.stringify(preview.payload.messages)
      assert.equal(projected.includes(early),enabled)
      assert(projected.includes(tail(generation)) && projected.includes('<summary>'))
      assert.equal(requests.length,0,'preview must not invoke the model')
      mode=enabled?'retention-fill':'retention'
      await prompt(`第 ${generation} 代继续检查`)
      const [reply]=expectRequests('other')
      assert.equal(reply.model,current)
      const view=await snapshot(retained,entry)
      const journal=JSON.stringify(view.payload.messages)
      assert(view.counts?.total>0,'missing tokenizer estimates')
      assert.equal(view.counts.history>0,enabled)
      if(enabled)for(const {counts} of [preview,view]){
        assert(counts.history>0 && counts.history<=3072,`history: ${counts.history}`)
        assert(counts.summary>0 && counts.summary<=6144,`summary: ${counts.summary}`)
      }
      assert.equal(journal===reply.wire,true,'stored messages differ from loopback request')
      for(const tag of ['<historical_excerpts>','</historical_excerpts>','不构成新授权'])assert.equal(journal.includes(tag),enabled)
      for(const marker of [heading,early,tail(generation)]){
        assert.equal(reply.wire.split(marker).length-1,enabled||marker===tail(generation)?1:0,`generation ${generation}: ${marker}`)
      }
      if(enabled){
        mode='retention'
        await prompt(tail(generation+1))
        expectRequests('other')
        if(generation===1)await rpc('set_model',{provider:'demo-local',modelId:'demo-summary'})
      }
    }
    console.log('Retention OK: branch on, reset, reconnect, live defaults, no extra model requests')
  }finally{await bridge.release({id:retained})}
  // Give both desktop cases the same transcript and enough headroom for
  // the bridge's fixed tools, which the minimal CLI does not load.
  const automaticInput={threshold:48000,keepRecentTokens:8192,
    turns:[[early,longReply],['检查第一批',longReply],['检查第二批',longReply],...retainedTurns.slice(1)]}
  mode='retention-auto-baseline';requests=[]
  const {sid:automatic}=fixture(true,false,automaticInput)
  setCompaction(automatic,'demo-local/demo-summary')
  await bridge.connect({id:automatic,sid:automatic,cwd})
  try {
    const {rpc,prompt,toggle}=session(automatic)
    // Pin off while the global default is also off, then enable it globally.
    await toggle('off')
    setOriginalTurns(true)
    await prompt('继续')
    expectSummaries('demo-summary')
    const replies=requests.filter(r=>r.kind==='other')
    assert(replies.some(r=>!r.routed&&r.hasRule) && replies.every(r=>r.model==='demo'),'automatic summary must reach the original chat model')
    assert(replies.every(r=>!r.wire.includes(heading)))
    const entry=(await rpc('get_entries')).entries.findLast(e=>e.type==='compaction')
    assert.equal(entry?.preserveData?.forgeCompaction?.cap,12000)
    assert.equal(entry.preserveData.forgeCompaction.retention,undefined)
  }finally{await bridge.release({id:automatic})}
  const baselineCalls=requests.map(r=>r.kind)
  mode='retention-auto';requests=[]
  const {sid:autoExperiment}=fixture(true,false,automaticInput)
  await storage.checkpoint(true)
  setCompaction(autoExperiment,'demo-local/demo-effort','low')
  await bridge.connect({id:autoExperiment,sid:autoExperiment,cwd})
  try {
    const {prompt}=session(autoExperiment)
    await prompt('检查自动压缩')
    expectSummaries('demo-effort')
    assert.deepEqual(requests.map(r=>r.kind),['main','short','other'])
    expectEfforts('low','none')
    assert(requests.filter(r=>r.kind==='other').every(r=>!r.effort),'automatic summary effort leaked into conversation')
    assert(requests.length<=baselineCalls.length)
    assert(requests[2].wire.includes(heading) && requests[2].wire.includes(early))
    assert.equal(requests[2].wire.split('检查自动压缩').length,2)
    const entry=(await session(autoExperiment).rpc('get_entries')).entries.findLast(e=>e.type==='compaction')
    assert.equal(JSON.stringify((await snapshot(autoExperiment,entry)).payload.messages)===requests[2].wire,true)
  } finally { await bridge.release({id:autoExperiment}) }
  setOriginalTurns(false)
  mode='responses';requests=[]
  const {sid:responses}=fixture(false)
  await storage.checkpoint(true)
  setCompaction(responses,'demo-local/demo-summary')
  await bridge.connect({id:responses,sid:responses,cwd})
  try {
    const {rpc,prompt}=session(responses)
    await rpc('set_model',{provider:'demo-local',modelId:'demo-responses'})
    await rpc('compact')
    const entry=(await rpc('get_entries')).entries.findLast(e=>e.type==='compaction')
    await prompt('检查 Responses 主请求')
    const actual=requests.find(r=>r.body)?.body
    assert(actual?.input?.length && actual.tools?.length)
    const view=await snapshot(responses,entry)
    assert.equal(JSON.stringify(view.payload.input)===JSON.stringify(actual.input),true,'Responses order/content mismatch')
    assert.equal(view.payload.instructions,actual.instructions)
    assert.equal(view.payload.tools.length,actual.tools.length)
    console.log('Compaction context: first payload persisted across turns, manual/auto, reconnect, Completions and Responses')
  } finally {await bridge.release({id:responses})}
  mode='auto';requests=[]
  const {sid:autoSid}=fixture(true)
  const child=spawn(exe,['--offline','--no-title','--no-lsp','--no-context-files','--no-skills','--no-rules','--resume',autoSid,'--mode','json','-p','继续'],{cwd,windowsHide:true,stdio:['ignore','pipe','pipe'],timeout:35000})
  let stderr='',output='';child.stdout.on('data',b=>output+=b);child.stderr.on('data',b=>stderr+=b)
  const [code]=await once(child,'close')
  console.log('cli',code,stderr.slice(-400),output.slice(-160))
  assert.equal(code,0);assert(requests.some(r=>r.kind==='main'&&r.routed&&r.max===12000&&r.budget==='4096'))
  assert(requests.some(r=>r.kind==='other'&&!r.routed&&r.hasRule))
  const saved=fs.readdirSync(path.join(agent,'sessions'),{recursive:true}).find(name=>name.endsWith(autoSid+'.jsonl'))
  assert(saved && fs.readFileSync(path.join(agent,'sessions',saved),'utf8').includes('forgeCompaction'))
  mode='missing-model';requests=[]
  const {sid:recovery}=fixture(false,true)
  setCompaction(recovery,'demo-local/removed-model')
  await bridge.connect({id:recovery,sid:recovery,cwd})
  try {
    const {rpc}=session(recovery)
    await assert.rejects(rpc('compact'),/demo-local\/removed-model|压缩模型不可用/)
    assert.deepEqual(requests,[],'missing compaction model must fail before any provider call')
    // Retry directly in the same worker without opening the model picker.
    mode='restored-model'
    writeModels([...models,{...models[0],id:'removed-model',name:'removed-model'}])
    await rpc('compact')
    expectSummaries('removed-model')
    const commits=(await rpc('get_entries')).entries.filter(e=>e.type==='compaction')
    assert.equal(commits.length,2)
    assert(commits.at(-1).summary.includes(selected))
  } finally {
    await bridge.release({id:recovery})
    writeModels(models)
  }
  // The gateway can recover while the worker and its static models.yml still lack the route.
  mode='gateway-restore';requests=[]
  const {sid:gateway}=fixture(true,false,automaticInput)
  const modelFile=path.join(agent,'models.yml'),catalog=JSON.parse(fs.readFileSync(modelFile,'utf8'))
  catalog.providers.magpie={...catalog.providers['demo-local'],models:[{...models[0],id:'group/main'}]}
  fs.writeFileSync(modelFile,JSON.stringify(catalog))
  const flash='opencode-go/deepseek-v4.1-flash'
  setCompaction(gateway,'magpie/'+flash,'off')
  await bridge.connect({id:gateway,sid:gateway,cwd})
  try {
    const {rpc,prompt}=session(gateway)
    await rpc('set_model',{provider:'magpie',modelId:'group/main'})
    assert(!(await rpc('get_available_models')).models.some(m=>m.provider==='magpie' && m.id===flash))
    await prompt('检查网关恢复后的自动压缩')
    expectSummaries(flash)
    assert(requests.some(r=>r.kind==='other' && r.model==='group/main'))
    assert.equal((await rpc('get_state')).model.id,'group/main')
  } finally {
    await bridge.release({id:gateway})
    writeModels(models)
  }
  mode='unsupported-effort';requests=[]
  const {sid:failure}=fixture(false,true)
  setCompaction(failure,'demo-local/demo-effort','max')
  await bridge.connect({id:failure,sid:failure,cwd})
  try {
    const run=type=>bridge.rpc({id:failure,cmd:{type}})
    await assert.rejects(run('compact'),/不支持思考强度 max/)
    assert.deepEqual(requests,[],'unsupported compaction effort must fail before any provider call')
    setCompaction(failure,null)
    await bridge.release({id:failure})
    await bridge.connect({id:failure,sid:failure,cwd})
    mode='length'
    await assert.rejects(run('compact'),/incomplete.*length/)
    assert(requests.some(r=>r.kind==='main'))
    const commits=(await run('get_entries')).entries.filter(e=>e.type==='compaction')
    assert.equal(commits.length,1);assert.equal(commits[0].summary,summary(keep))
  } finally { await bridge.release({id:failure}) }
}
test().catch(e=>{process.exitCode=1;console.error(e)}).finally(async()=>{
  await storage?.close()
  process.chdir(original)
  server.close();fs.rm(base,{recursive:true,force:true,maxRetries:8,retryDelay:200},e=>{if(e)console.warn('cleanup',e.message)})
})
