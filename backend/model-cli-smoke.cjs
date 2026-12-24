// Run in a disposable OMP home against a loopback-only model fixture.
'use strict'
const fs=require('node:fs'), os=require('node:os'), path=require('node:path'), http=require('node:http')
const {once}=require('node:events'), {setTimeout:delay}=require('node:timers/promises')
const assert=require('node:assert/strict'), pty=require('node-pty'),{Terminal}=require('@xterm/xterm')
const {profile}=require('./fuse-smoke.cjs')
const id='devin/deepseek-v4-1-flash-1017', name='DeepSeek V4.1 Flash · Devin'
const model={contextWindow:400000,cost:{cacheRead:0.007,cacheWrite:0,input:0.3,output:1.2},id,input:['text','image'],maxTokens:384000,name,reasoning:true,thinking:{efforts:['low','high','max'],mode:'effort'}}
const offered={id,display_name:name,magpie_label:name,context_length:256000,context_window:256000,max_input_tokens:256000,max_output_tokens:256000,object:'model',owned_by:'devin',modalities:{input:model.input,output:['text']},reasoning:true}
async function run(base){
  const original=process.cwd(),cwd=path.join(base,'project')
  const listing=process.env.FORGE_MODEL_FIXTURE==='stdin'?JSON.parse(fs.readFileSync(0,'utf8')):{data:[offered],first_id:id,last_id:id,object:'list',has_more:false}
  assert.equal(listing.data.find(m=>m.id===id).context_window,256000)
  const requests=[],term=new Terminal({cols:156,rows:44,allowProposedApi:true})
  const server=http.createServer((req,res)=>{
    requests.push([req.method,req.url]);res.setHeader('content-type','application/json')
    if(req.method==='GET'&&req.url==='/v1/models')return res.end(JSON.stringify(listing))
    res.writeHead(404);res.end('{}')
  })
  let cli,exited=false
  const screen=()=>Array.from({length:term.rows},(_,i)=>term.buffer.active.getLine(term.buffer.active.baseY+i)?.translateToString(true)).filter(Boolean).join('\n')
  try{
    server.listen(0,'127.0.0.1');await once(server,'listening')
    const port=server.address().port
    profile(base,cwd,path.join(base,'data'),port)
    process.chdir(original)
    const agent=process.env.PI_CODING_AGENT_DIR, config=path.join(agent,'config.yml'),file=path.join(agent,'models.yml')
    const provider={api:'openai-completions',apiKey:'offline',auth:'apiKey',baseUrl:`http://127.0.0.1:${port}/v1`,compat:{promptCacheSessionHeader:'x-session-affinity'},models:[model]}
    const input=JSON.stringify({providers:{magpie:provider}})
    fs.writeFileSync(file,input)
    fs.writeFileSync(config,fs.readFileSync(config,'utf8').replaceAll('demo-local/demo-root','magpie/'+id))
    const events=path.join(base,'events.jsonl'),ext=path.join(base,'observe.ts')
    fs.writeFileSync(ext,`import fs from 'node:fs'
export default function(pi){
 pi.on('session_start',(_,ctx)=>{
  if(ctx.agent.kind!=='main')return
  const r=ctx.modelRegistry
  const log=action=>{
   const model=r.getAvailable().find(m=>m.provider==='magpie'&&m.id===${JSON.stringify(id)})
   fs.appendFileSync(${JSON.stringify(events)},JSON.stringify([action,model?.contextWindow,ctx.model?.contextWindow,r.getProviderDiscoveryState?.('magpie')?.status])+'\\n')
  }
  log('start')
  for(const key of ['refreshIfStale','refreshProvider']){
    const fn=r[key].bind(r)
    r[key]=async(...args)=>{const result=await fn(...args);log([key,args[0],args[2]?.refreshCommandCredentials]);return result}
  }
 })
}`)
    cli=pty.spawn(process.env.FORGE_OMP,['--no-title','--no-lsp','--no-rules','--no-skills','--no-context-files','--extension',ext],{cwd,env:{...process.env,TERM:'xterm-256color'},cols:term.cols,rows:term.rows})
    const exit=new Promise(resolve=>cli.onExit(()=>{exited=true;resolve()}))
    cli.onData(data=>term.write(data));term.onData(data=>{if(!exited)cli.write(data)})
    const read=()=>fs.existsSync(events)?fs.readFileSync(events,'utf8').trim().split('\n').filter(Boolean).map(s=>JSON.parse(s)):[]
    const waitFor=async(check,ms=9500)=>{const limit=Date.now()+ms;while(!check()){if(exited||Date.now()>limit)throw Error('Native CLI stage timed out: '+JSON.stringify({events:read(),requests}));await delay(80)}}
    await waitFor(()=>read().length>0);await delay(450)
    const hits=()=>requests.filter(([method,url])=>method==='GET'&&url==='/v1/models').length
    console.log('Before Alt+M',read().at(-1),'GET /v1/models',hits())
    cli.write('\x1bm');await waitFor(()=>read().some(([a])=>a[0]==='refreshIfStale'));await delay(200)
    console.log('Alt+M',read().at(-1),'GET /v1/models',hits())
    assert.match(screen(),/400k ctx/i)
    assert.equal(read().at(-1)[1],400000)
    const sidebar=screen().split('\n').map(line=>line.split('│')[1]||'')
    const target=sidebar.findIndex(line=>line.includes('magpie'))
    assert(target>0)
    const count=sidebar.slice(0,target+1).filter(line=>line.includes('●')).length
    for(let i=0;i<count;i++){cli.write('\x1b[B');await delay(50)}
    await waitFor(()=>read().some(([a])=>a[0]==='refreshProvider'&&a[1]==='magpie'));console.log('provider',read().at(-1),'GET /v1/models',hits())
    cli.write('\x1b[15~');await waitFor(()=>read().some(([a])=>a[0]==='refreshProvider'&&a[1]==='magpie'&&a[2]));await delay(200)
    console.log('F5',read().at(-1),'GET /v1/models',hits())
    assert.match(screen(),/400k ctx/i)
    assert.equal(fs.readFileSync(file,'utf8'),input)
    assert.equal(read().at(-1)[1],400000)
    cli.write('\x1b');await waitFor(()=>!screen().includes('All models'))
    fs.writeFileSync(file,input.replace('400000','256000'))
    cli.write('\x1bm');await waitFor(()=>read().filter(([a])=>a[0]==='refreshIfStale').length===2)
    await waitFor(()=>/256k ctx/i.test(screen()))
    console.log('Alt+M after external file change',read().at(-1),'GET /v1/models',hits())
    assert.equal(read().at(-1)[1],256000)
    assert.equal(read().at(-1)[2],400000)
    assert(!requests.some(([method])=>method!=='GET'))
    cli.write('\x1b');await delay(200);cli.write('/quit');await delay(120);cli.write('\r');await Promise.race([exit,delay(3000)])
  }catch(e){console.error(screen().slice(0,2300));throw e}
  finally{if(cli&&!exited)cli.kill();term.dispose();server.close();server.closeAllConnections()}
}
// ConPTY can hold a directory handle until the Node host exits on Windows.
if(process.send){
  process.once('message',base=>run(base).then(()=>process.exit(0),e=>{console.error(e);process.exit(1)}))
}else{
  const base=fs.mkdtempSync(path.join(os.tmpdir(),'forge-altm-'))
  const child=require('node:child_process').fork(__filename,[],{stdio:['inherit','inherit','inherit','ipc']})
  child.once('exit',code=>{
    fs.rmSync(base,{recursive:true,force:true,maxRetries:5,retryDelay:200})
    process.exitCode=code??1
  })
  child.send(base)
}
