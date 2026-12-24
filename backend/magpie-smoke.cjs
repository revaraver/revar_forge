'use strict'
const fs=require('node:fs'),path=require('node:path'),os=require('node:os'),assert=require('node:assert/strict')
const {spawnSync}=require('node:child_process')
const {adapter}=require('../tools/engine/adapter.cjs')
const exe=path.join(process.env.LOCALAPPDATA,'Programs','magpie','magpie.com')
// Portable Magpie ignores XDG_CONFIG_HOME. Never run fixture commands against it.
for(const name of ['.portable','magpie.portable','data']){
  if(fs.existsSync(path.join(path.dirname(exe),name)))throw Error('测试需要非便携版 Magpie')
}
const tmp=fs.mkdtempSync(path.join(os.tmpdir(),'forge-magpie-'))
const env={SystemRoot:process.env.SystemRoot,ComSpec:process.env.ComSpec,Path:process.env.SystemRoot+'\\System32',TEMP:tmp,TMP:tmp,
  USERPROFILE:tmp,HOME:tmp,APPDATA:tmp,LOCALAPPDATA:tmp,XDG_CONFIG_HOME:tmp,XDG_CACHE_HOME:tmp,XDG_STATE_HOME:tmp,XDG_DATA_HOME:tmp,
  MAGPIE_TEST_SANDBOX:tmp,MAGPIE_NO_ACCOUNTS:'1',MAGPIE_NO_HANDOVER:'1',MAGPIE_NO_KEYCHAIN:'1',MAGPIE_NO_STATS:'1',MAGPIE_NO_INSTALL:'1',MAGPIE_NO_SHORTCUT:'1',
  MAGPIE_ADDR:'127.0.0.1:1',HTTPS_PROXY:'http://127.0.0.1:1',HTTP_PROXY:'http://127.0.0.1:1'}
function run(...args){
  const child=spawnSync(exe,args,{cwd:tmp,env,encoding:'utf8',windowsHide:true,timeout:25000,maxBuffer:2**20})
  if(child.status!==0)throw Error(`${args[0]} ${child.error?.code||child.status} ${String(child.stderr||child.stdout).slice(-440)}`)
}
try {
  const file=path.join(tmp,'forge.agent.mjs'),agent=path.join(tmp,'home/.omp/agent'),config=path.join(agent,'config.yml'),models=path.join(agent,'models.yml')
  fs.mkdirSync(agent,{recursive:true})
  fs.writeFileSync(file,adapter(tmp))
  fs.writeFileSync(config,'theme: preserved\nmodelRoles:\n  smol: keep\n')
  fs.writeFileSync(models,'providers:\n  unrelated:\n    api: openai-completions\n')
  run('plugin','add',file)
  run('provider','add','fixture','url=http://127.0.0.1:1/v1','key=fixture','models=one,two')
  for(const model of ['one','two']){
    run('revar_forge','fixture/'+model)
    const y=fs.readFileSync(config,'utf8'),m=fs.readFileSync(models,'utf8')
    assert(y.includes('magpie/fixture/'+model) && y.includes('preserved') && y.includes('smol: keep'))
    assert(m.includes('fixture/one') && m.includes('fixture/two') && m.includes('unrelated') && m.includes('apiKey:'))
  }
  const before=fs.readFileSync(models)
  const set=(key,value)=>run('revar_forge',key,value)
  set('thinking','auto')
  set('review','true')
  set('review-mode','agent-end')
  // CLI Spell rejects magpie/ IDs in free-text fields. The GUI calls Pick directly.
  set('review-model','@slow')
  set('review-wait','1')
  set('review-wake','blocker')
  const settings=fs.readFileSync(config,'utf8')
  for(const pair of ['defaultThinkingLevel: auto','enabled: true','reviewMode: agent-end',
    'continueSeverity: blocker','default: magpie/fixture/two','smol: keep'])assert(settings.includes(pair),pair)
  assert.match(settings,/advisor: ["']@slow["']/)
  assert.match(settings,/syncBacklog: ["']1["']/)
  set('review','false')
  assert.match(fs.readFileSync(config,'utf8'),/enabled: false/)
  assert(before.equals(fs.readFileSync(models)),'Advisor settings changed the model catalog')
  console.log('Advisor, thinking and role writes verified without changing models.yml')
  assert(!fs.existsSync(path.join(tmp,'.omp/agent/models.yml')))
  console.log('Magpie plugin registered, both YAML files updated, second selection and unrelated settings verified')
}finally{fs.rmSync(tmp,{recursive:true,force:true,maxRetries:5})}
