// Offline integration check. Only the OpenAI endpoint is simulated. OMP loads
// the bundled extension and executes the tool calls in a disposable profile.
'use strict'
const fs = require('node:fs'), path = require('node:path'), os = require('node:os')
const http = require('node:http'), assert = require('node:assert/strict')
const {randomUUID} = require('node:crypto')
const {once} = require('node:events')
const {spawn,execFileSync} = require('node:child_process')
const {buildSync} = require('esbuild')

const toolName = 'forge_recall'
const direct = process.argv.includes('--direct')
const exe = process.env.FORGE_OMP || path.join(process.env.LOCALAPPDATA,'omp','omp.exe')
const query = '雾桐'
const first = '雾桐的门牌是 WUTONG_6174。'
const second = '雾桐的邮编是 WUTONG_9281。'
const current = '请查找雾桐的旧记录 CURRENT_3186。'
const finalText = 'RECALL_FINISHED_7632'
const excluded = ['SUMMARY_ONE','SUMMARY_TWO','TOOL_OUTPUT','HIDDEN_USER','NO_DISPLAY','AGENT_USER','CURRENT_3186','OTHER_BRANCH']
const text = value => ({type:'text',text:value})

function fixture(agent,cwd,version) {
  const bucket = path.join(agent,'sessions','-project')
  fs.mkdirSync(bucket,{recursive:true})
  const sid = randomUUID(), start = Date.now()-60000, stamp = new Date(start).toISOString()
  const rows = [{type:'session',version:3,id:sid,cwd,timestamp:stamp,title:'离线回忆检查'}]
  let parentId = null
  function add(row) {
    const id = rows.length.toString(16).padStart(8,'0')
    const time = start + rows.length*100
    if(row.message) row.message.timestamp = time
    rows.push({id,parentId,timestamp:new Date(time).toISOString(),...row})
    parentId = id
    return id
  }
  const user = (content,fields={}) => add({type:'message',message:{role:'user',content,...fields}})
  const assistant = (content,stopReason='stop') => add({type:'message',message:{role:'assistant',content,
    provider:'demo-local',model:'demo',api:'openai-completions',stopReason,
    usage:{input:120,output:10,totalTokens:130,cacheRead:0,cacheWrite:0,cost:{input:0,output:0,cacheRead:0,cacheWrite:0,total:0}}}})
  const compact = (firstKeptEntryId,summary) => add({type:'compaction',method:'soft',firstKeptEntryId,summary,tokensBefore:4500})

  user('雾桐 HIDDEN_USER',{hidden:true})
  user(first)
  assistant([{type:'toolCall',id:'call_old',name:'read',arguments:{path:'example.txt'}}],'toolUse')
  add({type:'message',message:{role:'toolResult',toolCallId:'call_old',toolName:'read',isError:false,content:[text('雾桐 TOOL_OUTPUT')]}})
  assistant([text('雾桐 ASSISTANT_ONLY')])
  user('雾桐 NO_DISPLAY',{display:false})
  user('雾桐 AGENT_USER',{attribution:'agent'})
  const fork = parentId
  user('雾桐 OTHER_BRANCH')
  parentId = fork
  user('长文测试 '+('分词测试。Testing 123 ABC。'.repeat(250))+'END_MARKER')
  const middle = user('中间记录 MIDDLE_ONLY')
  assistant([text('已记录')])
  const rules=[], proofs=[]
  for(let n=1;n<=25;n++){
    const id='P'+String(n).padStart(3,'0')
    rules.push('- ['+id+'][用户已确认] 修复界面 COLD_'+id+' '+('样本'.repeat(n===1?25:150)))
    proofs.push('- '+id+' [已执行，待用户确认] 验证通过 PROOF_'+id)
  }
  rules.push('- [P026][用户已确认] 长期保持所有项目文件夹的设置继承和工作目录选择行为，项目移动时仍按新位置继承。来源：“我希望所有项目文件夹都保持设置继承和工作目录选择行为，移动时按照新位置继承。”')
  // Keep the active ledger over the folding threshold after cold work moves.
  for (let n=27;n<=46;n++) rules.push(`- [P0${n}][用户已确认] 长期约束 ${n} ${' sample'.repeat(45)}`)
  const summary=(items,details)=>['## P0 长期硬约束与未完成目标',items,'## 当前进展与决策',details,'## 续接所需信息','无','## 下一步','无'].join('\n')
  compact(middle,summary(rules.join('\n'),proofs.join('\n')+'\n雾桐 SUMMARY_ONE'))
  user([text(second)])
  assistant([text('已收到')])
  const recent = user('保留的最近一轮 RECENT_ONLY')
  assistant([text('明白')])
  // V2 inherits omitted rows. V3 selects only P026, leaving even recent
  // completed work available exclusively through branch recall.
  const appendix=version===3?'\n<files>\n'+Array.from({length:1200},(_,i)=>`src/file_${i}.ts`).join('\n')+'\n</files>':''
  compact(recent,summary(version===3?rules[25]:'无','雾桐 SUMMARY_TWO')+appendix)
  rows.at(-1).preserveData={forgeCompaction:{version,cap:24576}}

  const file = path.join(bucket,stamp.replace(/[.:]/g,'-')+'_'+sid+'.jsonl')
  fs.writeFileSync(file,rows.map(row=>JSON.stringify(row)).join('\n')+'\n')
  return sid
}

function toolCall(id,args) {
  const command = [toolName,...Object.entries(args).map(([key,value])=>`--${key} ${value}`)].join(' ')
  return {role:'assistant',content:null,tool_calls:[{id,type:'function',function:{name:direct?toolName:'bash',arguments:JSON.stringify(direct?args:{command})}}]}
}
function toolOutput(messages,id) {
  const result = messages.find(m=>m.role==='tool' && m.tool_call_id===id)
  assert(result,`model did not receive tool result for ${id}`)
  const output = JSON.stringify(result.content)
  for(const marker of excluded) assert(!output.includes(marker),`${id} leaked ${marker}: ${output}`)
  return output
}
function reply(body,step,env,cwd,version) {
  function tokenCount(value){
    const {encodings}=JSON.parse(execFileSync(exe,['toks',value,'--json'],{encoding:'utf8',windowsHide:true,env,cwd,timeout:15000}))
    return encodings.find(e=>e.name==='o200k_base').tokens
  }
  const {messages} = body
  if(step===0) {
    const exposed = direct ? body.tools?.some(t=>t.function?.name===toolName) : JSON.stringify(body).includes(toolName)
    assert(exposed,`${toolName} missing from the model tool list`)
    const context = JSON.stringify(messages)
    for(const marker of ['CURRENT_3186','SUMMARY_TWO','RECENT_ONLY','[P026][用户已确认]']) assert(context.includes(marker),`missing ${marker} in resumed context`)
    for(const marker of ['冷档索引','PROOF_P025','COLD_P025','引文回查']) assert.equal(context.includes(marker),version===2,`v${version} ${marker}`)
    for(const marker of ['WUTONG_6174','WUTONG_9281','HIDDEN_USER','NO_DISPLAY','AGENT_USER','TOOL_OUTPUT','ASSISTANT_ONLY','SUMMARY_ONE','COLD_P001','PROOF_P001']) {
      assert(!context.includes(marker),`history injected before calling ${toolName}: ${marker}`)
    }
    assert.equal(context.includes('我希望所有项目文件夹'),version===3)
    if(version===3){
      assert(!/COLD_P\d+|PROOF_P\d+|长期约束 \d+/.test(context),'unselected history reached the model')
      const content=messages.find(m=>m.role==='user' && JSON.stringify(m.content).includes('SUMMARY_TWO'))?.content
      const handoff=typeof content==='string'?content:content?.find(part=>part.text?.includes('SUMMARY_TWO'))?.text
      const match=/<summary>([\s\S]*?)<\/summary>/.exec(handoff)
      assert(match && match[1].includes('SUMMARY_TWO'),'missing handoff in the provider request')
      const tokens=tokenCount(match[1].trim())
      assert(tokens<=6144,`handoff and appendix reached ${tokens} tokens`)
    }
    return toolCall('call_search',{query,role:'user',limit:5,budget:800})
  }
  if(step===1) {
    const output = toolOutput(messages,'call_search')
    for(const original of [first,second]) assert(output.includes(original),`search missed ${original}: ${output}`)
    for(const marker of ['ASSISTANT_ONLY','MIDDLE_ONLY','RECENT_ONLY']) assert(!output.includes(marker),`unexpected search hit ${marker}: ${output}`)
    return toolCall('call_turn',{turn:1,budget:800})
  }
  if(step===2) {
    const output = toolOutput(messages,'call_turn')
    assert(output.includes(first) && output.includes('ASSISTANT_ONLY'),`turn 1 missing original: ${output}`)
    for(const marker of ['WUTONG_9281','MIDDLE_ONLY','RECENT_ONLY']) assert(!output.includes(marker),`turn 1 included another turn: ${output}`)
    return toolCall('call_budget',{turn:2,budget:256})
  }
  if(step===4) {
    const result=toolOutput(messages,'call_milestone')
    const id=version===3?'P025':'P001'
    assert(result.includes('COLD_'+id) && !result.includes('COLD_P002'),result.slice(0,280))
    if (version===3) {
      const offset=Number(/续读 offset=(\d+)/.exec(result)?.[1])
      assert(offset>0 && !result.includes('PROOF_'+id),'long milestone should have a second page')
      return toolCall('call_continue',{milestone:id,offset,budget:1000})
    }
    assert(result.includes('PROOF_'+id))
    return toolCall('call_active',{milestone:'P026',budget:1000})
  }
  if(step===5 && version===3) {
    const tail=toolOutput(messages,'call_continue')
    assert(tail.includes('PROOF_P025') && !tail.includes('COLD_P002') && !tail.includes('续读 offset='))
    return toolCall('call_active',{milestone:'P026',budget:1000})
  }
  if(step===(version===3?6:5)) {
    const active=toolOutput(messages,'call_active')
    assert(active.includes('#P026') && active.includes('我希望所有项目文件夹') && !active.includes('验证依据'))
    return {role:'assistant',content:finalText}
  }
  assert.equal(step,3,'unexpected request after final response')
  const output = messages.find(m=>m.role==='tool'&&m.tool_call_id==='call_budget')?.content
  assert(typeof output==='string'&&output.includes('长文测试')&&output.includes('offset=')&&!output.includes('END_MARKER'),JSON.stringify(output)?.slice(0,400))
  assert(!output.includes('lines truncated'))
  const offset = Number(/offset=(\d+)/.exec(output)[1])
  const bodyText = output.slice(output.indexOf('\n')+1,output.lastIndexOf('\n… 续读'))
  assert.equal(bodyText.length,offset,'cursor must follow the last character received')
  const tokens = tokenCount(output)
  console.log('Model received',tokens,'tokens for a 256-token turn budget')
  assert(tokens>190 && tokens<=256,JSON.stringify(output))
  return toolCall('call_milestone',{milestone:version===3?'P025':'P001',budget:1000})
}
function respond(res,stream,message,step) {
  const common = {id:`chatcmpl-recall-${step}`,model:'demo',created:Math.floor(Date.now()/1000)}
  const finish_reason = message.tool_calls ? 'tool_calls' : 'stop'
  const usage = {prompt_tokens:120,completion_tokens:40,total_tokens:160}
  if(!stream) {
    res.setHeader('Content-Type','application/json')
    res.end(JSON.stringify({...common,object:'chat.completion',choices:[{index:0,message,finish_reason}],usage}))
    return
  }
  res.writeHead(200,{'Content-Type':'text/event-stream'})
  const delta = message.tool_calls ? {role:'assistant',tool_calls:[{index:0,...message.tool_calls[0]}]} : message
  for(const part of [{choices:[{index:0,delta,finish_reason:null}]},{choices:[{index:0,delta:{},finish_reason}],usage}]) {
    res.write('data: '+JSON.stringify({...common,object:'chat.completion.chunk',...part})+'\n\n')
  }
  res.end('data: [DONE]\n\n')
}

async function test() {
  const bundle = buildSync({entryPoints:[path.join(__dirname,'forge-compaction.ts')],platform:'node',format:'esm',
    bundle:true,external:['@oh-my-pi/*'],write:false}).outputFiles[0].text
  if(process.argv.includes('--installed')) {
    const installed = path.join(os.homedir(),'.omp','agent','extensions','forge-compaction.ts')
    assert(fs.readFileSync(installed,'utf8')===bundle,'installed forge-compaction.ts differs from the project bundle')
  }
  for(const version of [2,3])await run(bundle,version)
}

async function run(bundle,version) {
  let step = 0, failure, env
  const base = fs.mkdtempSync(path.join(os.tmpdir(),'forge-recall-'))
  const agent = path.join(base,'.omp','agent'), ext = path.join(agent,'extensions'), cwd = path.join(base,'project')
  const server = http.createServer(async (req,res)=>{
    if(req.method!=='POST'){res.writeHead(404);res.end();return}
    try {
      req.setEncoding('utf8')
      let input = ''
      for await(const chunk of req) input += chunk
      const body = JSON.parse(input)
      respond(res,body.stream,reply(body,step,env,cwd,version),step)
      step++
    } catch(error) {
      failure ??= error
      res.writeHead(400,{'Content-Type':'application/json'})
      res.end(JSON.stringify({error:{message:'recall smoke check failed'}}))
    }
  })
  try {
    server.listen(0,'127.0.0.1')
    await once(server,'listening')
    for(const dir of [ext,cwd]) fs.mkdirSync(dir,{recursive:true})
    fs.writeFileSync(path.join(ext,'forge-compaction.ts'),bundle)
    fs.writeFileSync(path.join(agent,'config.yml'),JSON.stringify({modelRoles:{default:'demo-local/demo'},tools:{commands:!direct},
      compaction:{enabled:false,idleEnabled:false,asyncEnabled:false},retry:{enabled:false}}))
    fs.writeFileSync(path.join(agent,'models.yml'),JSON.stringify({providers:{'demo-local':{api:'openai-completions',apiKey:'offline',
      baseUrl:`http://127.0.0.1:${server.address().port}/v1`,models:[{id:'demo',name:'Demo',contextWindow:128000,maxTokens:32768,input:['text'],reasoning:false}]}}}))
    const sid = fixture(agent,cwd,version)
    env = {...process.env,HOME:base,USERPROFILE:base,PI_CONFIG_DIR:'.omp',PI_CODING_AGENT_DIR:agent,
      ANTIGRAVITY_GEMINI_DIR:path.join(base,'.gemini'),FORGE_DATA:path.join(base,'data'),NODE_OPTIONS:'',NO_PROXY:'127.0.0.1,localhost'}
    for(const key of ['ELECTRON_RUN_AS_NODE','PI_TERMINAL_OWNER_PID','WT_SESSION','WT_PROFILE_ID','FORGE_JOB_PIPE','FORGE_CHANGES_PIPE','FORGE_CONFIG_ROOT','FORGE_SQL_PRIMARY','PI_CONFIG_FILES','FORGE_PRIVATE_ROOT']) delete env[key]
    const child = spawn(exe,['--offline','--no-title','--no-lsp','--no-context-files','--no-skills','--no-rules',
      '--resume',sid,'--mode','json','-p',current],{cwd,env,windowsHide:true,stdio:['ignore','pipe','pipe'],timeout:35000})
    let stderr = '', stdout = ''
    child.stdout.setEncoding('utf8').on('data',chunk=>stdout+=chunk)
    child.stderr.setEncoding('utf8').on('data',chunk=>stderr+=chunk)
    const [code,signal] = await once(child,'close')
    if(failure) throw failure
    const details = `OMP exit ${code} (${signal}), requests ${step}\n${stderr.slice(-1000)}\n${stdout.slice(-600)}`
    assert.equal(code,0,details)
    assert.equal(step,version===3?7:6,details)
    assert(stdout.includes(finalText),`missing final reply: ${details}`)
    console.log(`${toolName} v${version} OK: two compactions, search, turn, historical milestone and full active record received`)
  } finally {
    server.close()
    await fs.promises.rm(base,{recursive:true,force:true,maxRetries:8,retryDelay:200})
  }
}
test().catch(error=>{console.error(error);process.exitCode=1})
