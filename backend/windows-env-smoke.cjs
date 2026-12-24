'use strict'
// Run after building the standalone package. Only the hidden Node child loads Forge.
const assert=require('node:assert/strict')
const fs=require('node:fs')
const path=require('node:path')
const Module=require('node:module')
const vm=require('node:vm')
const {execFileSync}=require('node:child_process')

const root=path.resolve(__dirname,'..')
const pkg=path.join(root,'.forge-runtime-standalone')
const node=path.join(pkg,'runtime','node','node.exe')
const system32=path.join(process.env.SystemRoot,'System32')
const powershell=path.join(system32,'WindowsPowerShell','v1.0','powershell.exe')

function windows(base){
  return {
    USERPROFILE:path.join(base,'profile'),HOME:path.join(base,'shell home'),
    APPDATA:path.join(base,'roaming'),LOCALAPPDATA:path.join(base,'local'),
    Path:[path.join(base,'user bin'),system32,path.dirname(powershell)].join(';')
  }
}

function checkWindows(env,expected,source){
  for(const [key,value] of Object.entries(expected)){
    const keys=Object.keys(env).filter(k=>k.toUpperCase()===key.toUpperCase())
    assert.equal(keys.length,1,`${source}: missing or duplicate ${key}`)
    assert.equal(env[keys[0]],value,`${source}: ${key}`)
  }
}

function checkTerminal(env,expected,source){
  checkWindows(env,expected,source)
  const leaked=Object.keys(env).filter(k=>/^(PI_|OMP_|ORBIT_|FORGE_)/i.test(k))
  assert.deepEqual(leaked,[],`${source}: private engine variables`)
}

async function ordinaryTerminal(loc,base){
  const expected=windows(base),term={id:'smoke',key:'shell',cwd:base}
  const filename=path.join(pkg,'backend','workspace.cjs')
  const load=Module.createRequire(filename),workspace=new Module(filename,module)
  const pty=load(path.join(pkg,'node_modules','node-pty'))
  const exit=Promise.withResolvers()
  // Keep termOpen's environment intact. Replace interactive startup with a one-shot
  // probe so neither a user profile nor terminal echo can affect the result.
  function spawn(shell,_args,options){
    assert.equal(path.basename(shell).toLowerCase(),'powershell.exe')
    assert.equal(options.cwd,base)
    checkTerminal(options.env,expected,'termOpen')
    const script=[
      "$ErrorActionPreference = 'Stop'",
      '$json = ConvertTo-Json -Compress -InputObject ([Environment]::GetEnvironmentVariables())',
      "[IO.File]::WriteAllText('terminal.json', $json)"
    ].join('; ')
    const proc=pty.spawn(powershell,['-NoLogo','-NoProfile','-NonInteractive','-Command',script],options)
    proc.onExit(({exitCode})=>exit.resolve(exitCode))
    return proc
  }
  workspace.require=name=>name==='node-pty'?{spawn}:load(name)
  workspace.load(filename)
  let output=''
  function broadcast(event){if(event.type==='term')output=(output+event.text).slice(-1000)}
  const ws=workspace.exports({broadcast,modes:new Map(),ompPath:loc.ompPath,dataDir:loc.dataDir})
  const timer=setTimeout(()=>exit.reject(Error('PowerShell PTY timed out')),15000)
  try{
    ws.termOpen(term)
    assert.equal(await exit.promise,0,`PowerShell PTY failed: ${output}`)
    checkTerminal(JSON.parse(fs.readFileSync(path.join(base,'terminal.json'),'utf8')),expected,'PowerShell')
  }finally{
    clearTimeout(timer)
    await ws.termClose(term)
  }
}

async function concurrentLinks(loc){
  // Exercise the packaged fileAction without loading Electron or a broker client.
  // A frozen environment also detects temporary writes restored before the next tick.
  const env=Object.freeze({...process.env}),pending=[]
  const shell={openExternal(url){
    const gate=Promise.withResolvers()
    pending.push({url,...gate})
    return gate.promise
  }}
  const noop=()=>{}
  const app={setName:noop,setPath:noop,setAppUserModelId:noop,getPath:()=>loc.work,
    disableHardwareAcceleration:noop,requestSingleInstanceLock:()=>false,quit:noop}
  function mock(name){
    switch(name){
      case 'electron':return {app,shell,ipcMain:{on:noop,handle:noop}}
      case 'node:path':case 'node:os':case 'node:url':return require(name)
      case 'node:fs':return {existsSync:()=>false}
      case './backend/locations.cjs':return loc
      case './backend/engine.cjs':return {paths:()=>loc}
      case './backend/history.cjs':return {}
      case './backend/notification-sounds.mjs':return {createSoundTracker:noop}
      case './backend/history-pages.cjs':return {createHistoryPages:noop}
      case './backend/legacy-history.cjs':return {createLegacyHistory:noop}
      case './backend/omp-settings.cjs':case './backend/client.cjs':case './backend/process-control.cjs':
      case './backend/delete-session.cjs':case './backend/desktop-plan.cjs':case './backend/panel-host.cjs':return noop
      default:throw Error(`Unexpected desktop dependency: ${name}`)
    }
  }
  const filename=path.join(pkg,'desktop.cjs')
  const fileAction=vm.runInNewContext(fs.readFileSync(filename,'utf8')+'\n;fileAction',{
    require:mock,__dirname:pkg,URL,process:Object.freeze({env,platform:'win32'})
  },{filename})
  const urls=['https://example.invalid/first','https://example.invalid/second']
  const [first,second]=urls.map(target=>fileAction(null,{action:'open',path:target}))
  assert.deepEqual(pending.map(p=>p.url),urls)
  assert.deepEqual({...process.env},env)
  pending[0].resolve()
  await first
  assert.deepEqual({...process.env},env)
  pending[1].reject(Error('mock open failed'))
  await assert.rejects(second,/mock open failed/)
  assert.deepEqual({...process.env},env)
}

async function probe(){
  const base=process.cwd(),storage=path.join(base,'private')
  assert.equal(path.relative(node,process.execPath),'')
  assert.equal(path.relative(root,path.dirname(base)),'')
  assert.match(path.basename(base),/^\.forge-runtime-env-[a-z0-9]{6}$/i)
  assert.equal(process.env.FORGE_PRIVATE_ROOT,storage)
  checkWindows(process.env,windows(base),'isolated Node')
  const loc=require(path.join(pkg,'backend','locations.cjs'))
  checkWindows(process.env,windows(base),'standalone host')
  assert.equal(loc.standalone,true)
  assert.equal(loc.dataDir,path.join(storage,'data'))
  assert.equal(process.env.FORGE_SQL_PRIMARY,'1')
  const before={...process.env}
  const engine=require(path.join(pkg,'backend','engine.cjs')).engineEnv()
  assert.equal(engine.PI_CODING_AGENT_DIR,path.join(storage,'home','.omp','agent'))
  assert.equal(engine.PI_CONFIG_FILES,path.join(pkg,'runtime','pinned.yml'))
  await concurrentLinks(loc)
  await ordinaryTerminal(loc,base)
  assert.deepEqual({...process.env},before)
}

function main(){
  assert.equal(process.platform,'win32','Windows standalone build required')
  fs.accessSync(path.join(pkg,'.forge-standalone'))
  const base=fs.mkdtempSync(path.join(root,'.forge-runtime-env-'))
  try{
    const user=windows(base)
    for(const dir of [user.USERPROFILE,user.HOME,user.APPDATA,user.LOCALAPPDATA,path.join(base,'user bin')])fs.mkdirSync(dir)
    const env={...user,SystemRoot:process.env.SystemRoot,WINDIR:process.env.SystemRoot,ComSpec:path.join(system32,'cmd.exe'),
      HOMEDRIVE:user.USERPROFILE.slice(0,2),HOMEPATH:user.USERPROFILE.slice(2),TEMP:base,TMP:base,
      FORGE_PRIVATE_ROOT:path.join(base,'private'),PSModulePath:path.join(path.dirname(powershell),'Modules'),
      PSModuleAnalysisCachePath:path.join(base,'module-cache')}
    execFileSync(node,[__filename,'--probe'],{cwd:base,env,windowsHide:true,stdio:['ignore','pipe','pipe'],timeout:35000})
  }finally{
    fs.rmSync(base,{recursive:true,force:true,maxRetries:10,retryDelay:200})
  }
  console.log('Standalone Windows environment: ordinary PowerShell PTY and concurrent external links passed')
}

if(process.argv[2]==='--probe'){
  // An unresolved promise with no active handles must not count as a pass.
  process.exitCode=1
  probe().then(()=>process.exit(0),error=>{console.error(error);process.exit(1)})
}else main()
