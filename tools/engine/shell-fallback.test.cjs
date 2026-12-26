'use strict'
const {test}=require('node:test')
const assert=require('node:assert/strict')
const fs=require('node:fs')
const os=require('node:os')
const path=require('node:path')
const {spawnSync}=require('node:child_process')
const {createHash}=require('node:crypto')
const {setTimeout:delay}=require('node:timers/promises')
const {pending,swap}=require('./sync-shell.cjs')

const windows={skip:process.platform!=='win32'}
const staged='new shell'
const hash=createHash('sha256').update(staged).digest('hex')

function fixture(t,script,{bridge=true,contents=staged,busy=false}={}){
  const root=fs.mkdtempSync(path.join(os.tmpdir(),'forge fallback '))
  t.after(()=>fs.promises.rm(root,{recursive:true,force:true,maxRetries:10,retryDelay:100}))
  const exe=path.join(root,'revar_forge.exe'),next=exe+'.pending'
  const entry=path.join(root,'resources/app/entry.cjs')
  const node=path.join(root,'runtime/node/node.exe')
  const proof=path.join(root,'started.json')
  fs.mkdirSync(path.dirname(entry),{recursive:true})
  fs.mkdirSync(path.dirname(node),{recursive:true})
  fs.copyFileSync(process.execPath,exe)
  if(bridge)fs.copyFileSync(process.execPath,node)
  fs.writeFileSync(next,contents)

  // Node with ignored stdin and no arguments does not auto-load index.js.
  // Preload it after pending sanitizes the bridge environment. Only the
  // relaunched executable records proof, without changing its arguments.
  fs.writeFileSync(path.join(root,'index.js'),`
    if(${busy}&&process.execPath===${JSON.stringify(node)}){
      const fs=require('node:fs'),rename=fs.renameSync
      fs.renameSync=(from,to)=>{
        if(to===${JSON.stringify(exe)}){
          fs.renameSync=rename
          throw Object.assign(Error('image still mapped'),{code:'EPERM'})
        }
        return rename(from,to)
      }
    }
    if(process.execPath===${JSON.stringify(exe)}){
      const fs=require('node:fs')
      const proof=${JSON.stringify(proof)}
      fs.writeFileSync(proof+'.tmp',JSON.stringify({cwd:process.cwd(),args:process.argv.slice(1)}))
      process.on('exit',()=>{
        process.chdir(require('node:path').dirname(process.cwd()))
        fs.renameSync(proof+'.tmp',proof)
      })
    }
  `)
  fs.writeFileSync(entry,`
    const fs=require('node:fs'),path=require('node:path'),cp=require('node:child_process')
    const app={isPackaged:true,exit(code){fs.writeSync(1,'exit');process.exit(code)}}
    const spawn=cp.spawn
    cp.spawn=(file,args,options)=>{
      options.env.NODE_OPTIONS='--require="'+path.resolve('index.js').replaceAll('\\\\','/')+'"'
      return spawn(file,args,options)
    }
    process.type='browser'
    function start(require){
      const resume=()=>fs.writeSync(1,'resume')
      const permission=require(${JSON.stringify(require.resolve('../../backend/launch-permission.cjs'))})
      if(!(${pending.toString()})(${JSON.stringify(hash)},${JSON.stringify(script)},resume,permission))fs.writeSync(1,'direct')
    }
    start(name=>name==='electron'?{app}:require(name))
  `)
  function launch(){
    const env={...process.env}
    for(const key of Object.keys(env))if(/^(?:FORGE_PRIVATE_ROOT|FORGE_UPDATE_TOKEN|NODE_OPTIONS|NODE_PATH|ELECTRON_RUN_AS_NODE)$/i.test(key))delete env[key]
    const parent=spawnSync(exe,[entry],{cwd:root,env,windowsHide:true,encoding:'utf8',timeout:10000})
    assert.equal(parent.status,0,parent.error?.message||parent.stderr)
    return parent.stdout
  }
  async function expectFallback(){
    assert.equal(launch(),'exit')
    const deadline=Date.now()+10000
    while(!fs.existsSync(proof)){
      if(Date.now()>=deadline){
        const log=path.join(root,'startup-error.log')
        assert.fail(fs.existsSync(log)?fs.readFileSync(log,'utf8'):'Old desktop did not restart')
      }
      await delay(50)
    }
    assert.deepEqual(JSON.parse(fs.readFileSync(proof,'utf8')),{cwd:root,args:[]})
    assert.ok(fs.existsSync(exe+'.attempt-'+hash))
  }
  return {root,exe,next,launch,expectFallback}
}

test('桥接程序缺失时留在当前进程启动桌面',windows,t=>{
  const {launch,next}=fixture(t,'exit 0',{bridge:false})
  assert.match(launch(),/^(resume|direct)$/)
  assert.equal(fs.readFileSync(next,'utf8'),staged)
})

test('PowerShell 静默退出码为零时重启旧版，同一待安装版本下次直接启动',windows,async t=>{
  const {launch,next,expectFallback}=fixture(t,'exit 0')
  await expectFallback()
  assert.equal(fs.readFileSync(next,'utf8'),staged)
  assert.equal(launch(),'direct')
})

// Supply the swap script with a private launcher. Never invoke Explorer or UAC.
function interceptStart(body){
  return `function Start-ForgeDesktop($FilePath,$WorkingDirectory,$backup){
    $observed=[IO.Path]::Combine($WorkingDirectory,'observed.txt')
    [IO.File]::WriteAllText($observed,'unexpected executable')
    if ((Get-Item -LiteralPath $FilePath).Length -lt 256) { [IO.File]::WriteAllText($observed,[IO.File]::ReadAllText($FilePath)) }
    ${body}
  }\n`+swap
}

test('待安装文件哈希不符时跳过切换并重启旧版',windows,async t=>{
  const {root,next,expectFallback}=fixture(t,interceptStart("throw 'unexpected launch'"),{contents:'tampered'})
  await expectFallback()
  assert.equal(fs.existsSync(path.join(root,'observed.txt')),false)
  assert.equal(fs.readFileSync(next,'utf8'),'tampered')
})

test('过期的就绪标记不能授权替换或清理旧版',windows,async t=>{
  const {root,exe,next,expectFallback}=fixture(t,interceptStart("throw 'unexpected launch'"))
  const ready=exe+'.previous-'+hash+'.ready'
  fs.writeFileSync(ready,'stale')
  await expectFallback()
  assert.equal(fs.existsSync(path.join(root,'observed.txt')),false)
  assert.equal(fs.readFileSync(next,'utf8'),staged)
  assert.equal(fs.readFileSync(ready,'utf8'),'stale')
})

test('新版退出时映像短暂占用，释放后仍可还原并启动旧版',windows,async t=>{
  const {exe,expectFallback}=fixture(t,interceptStart("throw 'launch failed'"),{busy:true})
  await expectFallback()
  assert.equal(fs.existsSync(exe+'.previous-'+hash),false)
})

for(const [reason,body] of [
  ['启动失败',"throw 'launch failed'"],
  ['子进程立即异常退出',`$child=[pscustomobject]@{ExitCode=1;HasExited=$true}
    $child | Add-Member -MemberType ScriptMethod -Name WaitForExit -Value {param($ms) return $true}
    return $child`]
]){
  test(`替换后${reason}时还原并启动旧版`,windows,async t=>{
    const {root,exe,expectFallback}=fixture(t,interceptStart(body))
    await expectFallback()
    assert.equal(fs.readFileSync(path.join(root,'observed.txt'),'utf8'),staged)
    assert.equal(fs.existsSync(exe+'.previous-'+hash),false)
  })
}
