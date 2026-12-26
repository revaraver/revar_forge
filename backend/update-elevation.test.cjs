'use strict'
const {test}=require('node:test')
const assert=require('node:assert/strict')
const {spawn}=require('node:child_process')
const {once}=require('node:events')
const fs=require('node:fs')
const os=require('node:os')
const {join,dirname}=require('node:path')
const {openElevation}=require('./update-elevation.cjs')
const windows={skip:process.platform!=='win32',timeout:15000}

function fixture(t){
  const dir=fs.realpathSync.native(fs.mkdtempSync(join(os.tmpdir(),"Forge 用户's $更新 [1]-")))
  t.after(()=>fs.promises.rm(dir,{recursive:true,force:true,maxRetries:5}))
  const root=join(dir,'旧版 目录'),stage=join(fs.mkdtempSync(join(dir,'.revar-forge-update-')),'revar_forge')
  const previous=root+'.previous-'+require('node:crypto').randomUUID()
  for(const folder of [root,stage]){
    fs.mkdirSync(folder,{recursive:true})
    fs.writeFileSync(join(folder,'version'),folder===root?'old':'new')
  }
  return {root,stage,previous}
}
const version=dir=>fs.readFileSync(join(dir,'version'),'utf8')
// Inject a direct, hidden child. No test invokes the RunAs launcher.
async function start(t,paths){
  let child
  const broker=await openElevation(paths,{launch(exe,args,options){
    child=spawn(exe,args,options)
    return child
  }})
  t.after(()=>broker.close())
  return {broker,child}
}

test('当前权限下完成安装和回滚，关闭管道后助手退出',windows,async t=>{
  const paths=fixture(t),{root,stage,previous}=paths
  const {broker,child}=await start(t,paths)
  await broker.move(root,previous)
  await broker.move(stage,root)
  assert.equal(version(root),'new')
  assert.equal(version(previous),'old')
  await broker.move(root,stage)
  await broker.move(previous,root)
  assert.equal(version(root),'old')
  assert.equal(version(stage),'new')
  await assert.rejects(broker.move(root,previous),/禁止/)
  const exited=once(child,'exit')
  broker.close()
  await exited
  await assert.rejects(broker.move(root,previous),/关闭/)
})

test('只允许固定方向，不覆盖目录、文件或链接，不穿过中途替换的重解析点',windows,async t=>{
  const paths=fixture(t),{root,stage,previous}=paths
  const {broker}=await start(t,paths)
  await assert.rejects(broker.move(stage,previous),/禁止/)
  await assert.rejects(broker.move(root,previous+'-outside'),/禁止/)
  await assert.rejects(broker.move(stage,root),/禁止/)
  fs.writeFileSync(previous,'keep')
  await assert.rejects(broker.move(root,previous),/未覆盖/)
  assert.equal(fs.readFileSync(previous,'utf8'),'keep')
  fs.unlinkSync(previous)
  fs.symlinkSync(root,previous,'junction')
  await assert.rejects(broker.move(root,previous),/未覆盖/)
  await assert.rejects(broker.move(previous,root),/禁止/)
  fs.unlinkSync(previous)
  await broker.move(root,previous)
  const work=dirname(stage),saved=work+'-saved'
  fs.renameSync(work,saved)
  fs.symlinkSync(saved,work,'junction')
  await assert.rejects(broker.move(stage,root),/重解析点/)
  assert.equal(version(stage),'new')
  assert.equal(version(previous),'old')
  assert.equal(fs.existsSync(root),false)
  await broker.move(previous,root)
  assert.equal(version(root),'old')
})

test('目录暂时占用时可在同一通道重试',windows,async t=>{
  const paths=fixture(t),{root,previous}=paths
  const {broker}=await start(t,paths)
  const lock=spawn(process.execPath,['-e',`process.on('disconnect',()=>process.exit());process.send('ready')`],{
    cwd:root,windowsHide:true,stdio:['ignore','ignore','ignore','ipc']
  })
  try{
    await once(lock,'message')
    await assert.rejects(broker.move(root,previous),{syscall:'rename',code:'EPERM'})
  }finally{
    const exited=once(lock,'exit')
    lock.disconnect()
    await exited
  }
  await broker.move(root,previous)
  assert.equal(version(previous),'old')
})

test('助手意外退出后拒绝继续切换目录',windows,async t=>{
  const paths=fixture(t),{root,previous}=paths
  const {broker,child}=await start(t,paths)
  const exited=once(child,'exit')
  child.kill()
  await exited
  await assert.rejects(broker.move(root,previous),/退出|断开|ECONNRESET|EPIPE/)
  assert.equal(version(root),'old')
  assert.equal(fs.existsSync(previous),false)
})

test('在请求权限前拒绝不安全路径，区分取消和未提权',windows,async t=>{
  const paths=fixture(t)
  const launch=()=>assert.fail('不应启动助手')
  for(const previous of ['..\\relative','\\\\server\\share\\dir',paths.root,paths.root+'\\child',paths.root+'\\..\\other',paths.root+':stream']){
    await assert.rejects(openElevation({...paths,previous},{launch}),/更新目录/)
  }
  const other=join(dirname(paths.root),'其他应用')
  await assert.rejects(openElevation({...paths,previous:other},{launch}),/更新目录/)
  await assert.rejects(openElevation({...paths,stage:join(other,'revar_forge')},{launch}),/更新目录/)
  await assert.rejects(openElevation({...paths,stage:join(dirname(paths.stage),'other')},{launch}),/更新目录/)
  for(const [code,reason] of [[1223,/取消/],[5,/未获得管理员权限/]]){
    await assert.rejects(openElevation(paths,{launch:(_exe,_args,options)=>spawn(process.execPath,['-e',`process.exit(${code})`],options)}),reason)
  }
})
