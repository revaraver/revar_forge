'use strict'
const {test}=require('node:test')
const assert=require('node:assert/strict')
const path=require('node:path')
const fs=require('node:fs')
const vm=require('node:vm')
const {spawnSync}=require('node:child_process')
const {createHash}=require('node:crypto')
const {swap}=require('./sync-shell.cjs')

test('正常和更新启动直接进入桌面，保留原更新令牌，不再请求二次提权',()=>{
  const run=vm.compileFunction(fs.readFileSync(require.resolve('./launch.cjs'),'utf8'),['require','process','__dirname'])
  const root=path.resolve('便携 Forge')
  for(const token of [undefined,'f27509db-8a78-4567-874d-583296ea3ff0']){
    const events=[],env={FORGE_UPDATE_TOKEN:token}
    run(name=>{
      if(name==='node:path')return path
      if(name===path.join(root,'backend/locations.cjs'))return {work:'workspace'}
      assert.equal(name,path.join(root,'desktop.cjs'))
      events.push('desktop')
    },{env,chdir:dir=>events.push(dir)},path.join(root,'resources/app'))
    assert.deepEqual(events,['workspace','desktop'])
    assert.equal(env.FORGE_UPDATE_TOKEN,token)
  }
})

test('旧独立版只切换通过完整性检查的待安装文件，失败保留旧文件',{skip:process.platform!=='win32'},t=>{
  const dir=fs.mkdtempSync(path.join(require('node:os').tmpdir(),'forge-shell-'))
  t.after(()=>fs.rmSync(dir,{recursive:true,force:true}))
  const exe=path.join(dir,'revar_forge.exe'),next=exe+'.pending'
  fs.writeFileSync(exe,'old');fs.writeFileSync(next,'new')
  const script=`function Start-Process($FilePath,$WorkingDirectory,$Verb){if($Verb -ne 'RunAs'){throw 'Missing RunAs'}}\n`+swap
  for(const valid of [false,true]){
    const hash=createHash('sha256').update(valid?'new':'other').digest('hex')
    const result=spawnSync('powershell.exe',['-NoProfile','-NonInteractive','-Command',script],{windowsHide:true,encoding:'utf8',env:{...process.env,FORGE_SHELL_PID:'2147483647',FORGE_SHELL_HASH:hash,FORGE_SHELL_DIR:dir}})
    assert.equal(result.status,valid?0:1,fs.existsSync(path.join(dir,'startup-error.log'))?fs.readFileSync(path.join(dir,'startup-error.log'),'utf8'):result.stderr)
    assert.equal(fs.readFileSync(exe,'utf8'),valid?'new':'old')
    assert.equal(fs.existsSync(next),!valid)
  }
})
