'use strict'
const test=require('node:test'),assert=require('node:assert/strict')
const fs=require('node:fs'),os=require('node:os'),path=require('node:path')
const {spawnSync}=require('node:child_process')
const register=require('./command-registration.cjs')

const missing={kind:null,value:null}
const variable=(value,kind='ExpandString')=>({kind,value})
function put(file,value){
  fs.mkdirSync(path.dirname(file),{recursive:true})
  fs.writeFileSync(file,value)
}
function fixture(t){
  const home=fs.mkdtempSync(path.join(os.tmpdir(),'forge-commands-'))
  t.after(()=>fs.rmSync(home,{recursive:true,force:true}))
  const local=path.join(home,'本机 Local'),root=path.join(home,'Forge 中文 & 100% !')
  const bin=path.join(local,'revar_forge','commands'),dataDir=path.join(home,'data')
  const node=path.join(root,'runtime/node/node.exe'),entry=path.join(root,'fomp.cjs')
  put(node,'fixture');put(entry,'fixture');fs.mkdirSync(local)
  const env={USERPROFILE:home,LOCALAPPDATA:local,PATHEXT:'.CMD;.EXE;.XYZ'}
  const registry={user:missing,machine:'',apps:[]}
  const events=[]
  const system={env,read:async()=>structuredClone(registry),write:async(before,after)=>{
    assert.deepEqual(before,registry.user)
    events.push('user');registry.user=after
  },notify:async()=>{events.push('notify')}}
  const run=(action,base=root)=>register({action,root:base,dataDir},system)
  return {home,root,bin,entry,node,run,env,registry,system,events}
}

test('首次查询不落盘；无用户 PATH 时并发注册只写一次，注销恢复缺失的键',async t=>{
  const {bin,run,env,registry,events}=fixture(t)
  const initial=await run('status')
  assert.equal(initial.canRegister,true);assert.equal(initial.registered,false)
  assert.equal(fs.existsSync(bin),false);assert.deepEqual(events,[])
  const [result,again]=await Promise.all([run('register'),run('register')])
  assert(result.registered&&result.canUnregister&&again.registered)
  assert.equal(registry.user.value,bin);assert.equal(env.Path,undefined)
  assert.deepEqual(events,['user','notify'])
  assert.deepEqual((await run('status')).commands.map(c=>c.status),['managed','managed'])
  assert.equal((await run('unregister')).registered,false)
  assert.equal((await run('unregister')).canUnregister,false)
  assert.deepEqual(registry.user,missing);assert.deepEqual(events,['user','notify','user','notify'])
  assert.deepEqual(fs.readdirSync(bin),[])
})

for(const kind of ['String','ExpandString'])test(`保留用户 ${kind} 原文与后续编辑，不将进程和系统路径写回`,async t=>{
  const {home,bin,run,env,registry}=fixture(t)
  const tools=path.join(kind==='String'?home:'%USERPROFILE%','tools')
  const original='"'+tools+'";;'+path.join(home,'文 档')+';'
  env.Path=path.join(home,'process')
  registry.machine=path.join(home,'system')
  registry.user=variable(original,kind)
  await run('register')
  assert.deepEqual(registry.user,variable(original+';'+bin,kind))
  const more=';'+path.join(home,'later')
  registry.user.value+=more
  await run('unregister')
  assert.deepEqual(registry.user,variable(original+more,kind))
})

test('保留已有的变量形式的 PATH 目录，命令注销不会删除该目录项',async t=>{
  const {registry,run,events}=fixture(t)
  const existing=variable('"'+path.join('%LOCALAPPDATA%','revar_forge','commands')+'"')
  registry.user=structuredClone(existing)
  assert((await run('register')).registered)
  await run('unregister')
  assert.deepEqual(registry.user,existing);assert.deepEqual(events,[])
})

function legacy(root){
  return `@echo off\r\nsetlocal\r\n"${path.join(root,'runtime/node/node.exe')}" "${path.join(root,'fomp.cjs')}" %*\r\nexit /b %errorlevel%\r\n`
}
test('识别 .local/bin 中两个已有入口并保留，混合注册只管理缺少的命令',async t=>{
  const {home,root,env,bin,events,run}=fixture(t)
  const dir=path.join(home,'.local/bin'),rf=path.join(dir,'rf.cmd'),fomp=path.join(dir,'fomp.cmd')
  env.Path=dir
  const script=legacy(root)
  put(rf,script);put(fomp,script)
  const status=await run('status')
  assert(status.registered&&!status.canRegister&&!status.canUnregister)
  await run('register');await run('unregister')
  assert.deepEqual(events,[]);assert.equal(fs.existsSync(bin),false)
  assert.equal(fs.readFileSync(fomp,'utf8'),script)
  fs.unlinkSync(fomp)
  const mixed=await run('register')
  assert.deepEqual(mixed.commands.map(c=>c.status),['external','managed'])
  assert(!fs.existsSync(path.join(bin,'rf.cmd')))
  await run('unregister')
  assert.equal(fs.readFileSync(rf,'utf8'),script)
  assert(!fs.existsSync(path.join(bin,'fomp.cmd')))
  put(fomp,legacy(path.join(home,'other')))
  await assert.rejects(run('register'),/已保留/)
  assert.equal(fs.readFileSync(fomp,'utf8'),legacy(path.join(home,'other')))
})

for(const [source,filename] of [['machine','rf.EXE'],['process','fomp.PS1'],['user','rf.xyz'],['user','fomp.cmd'],['apps','rf.exe']]){
  test(`拒绝覆盖来自 ${source} 的 ${filename}，两个名字一起检查`,async t=>{
    const {home,root,env,registry,events,bin,run}=fixture(t)
    const dir=path.join(home,'私人 文件'),file=path.join(dir,filename)
    const original=legacy(root)+'echo private\r\n'
    if(source==='apps')registry.apps.push('HKEY_CURRENT_USER\\Software\\Microsoft\\Windows\\CurrentVersion\\App Paths\\'+filename)
    else{
      put(file,original)
      if(source==='machine')registry.machine=dir
      if(source==='process')env.PATH=dir
      if(source==='user')registry.user=variable(path.join('%USERPROFILE%','私人 文件'))
    }
    const state=await run('status')
    assert.equal(state.canRegister,false);assert(state.commands.some(c=>c.status==='conflict'))
    await assert.rejects(run('register'),/已保留/)
    await run('unregister')
    assert(!fs.existsSync(bin));assert.deepEqual(events,[])
    if(source!=='apps')assert.equal(fs.readFileSync(file,'utf8'),original)
  })
}

test('安装移动后须显式切换；仅新位置可注销，修复丢失的自有入口与 PATH',async t=>{
  const {home,root,bin,run,registry}=fixture(t)
  await run('register')
  const moved=path.join(home,'移动版')
  fs.renameSync(root,moved)
  const status=await run('status',moved)
  assert.equal(status.previous,root);assert(status.canRegister&&!status.canUnregister)
  await run('unregister',moved)
  assert.equal(registry.user.value,bin)
  assert((await run('register',moved)).registered)
  assert.equal(fs.realpathSync(path.join(bin,'package')),fs.realpathSync(moved))
  fs.unlinkSync(path.join(bin,'fomp.cmd'));registry.user=missing
  assert.equal((await run('status',moved)).registered,false)
  assert((await run('register',moved)).registered)
  await run('unregister',moved)
  assert.deepEqual(registry.user,missing);assert(fs.existsSync(path.join(moved,'fomp.cjs')))
})

test('注册后出现外部冲突时仍可注销自有命令，保留其他目录中的文件',async t=>{
  const {home,bin,run,registry}=fixture(t)
  await run('register')
  const dir=path.join(home,'额外目录'),other=path.join(dir,'fomp.exe')
  put(other,'private');registry.user.value+=';'+dir
  const state=await run('status')
  assert(!state.registered&&!state.canRegister&&state.canUnregister)
  await run('unregister')
  assert.deepEqual(fs.readdirSync(bin),[])
  assert.equal(fs.readFileSync(other,'utf8'),'private');assert.equal(registry.user.value,dir)
})

test('拒绝接管专用目录内的原有文件或修改过的脚本',async t=>{
  const {bin,run,registry}=fixture(t)
  const file=path.join(bin,'rf.cmd')
  put(file,'custom')
  await assert.rejects(run('register'),/已保留/)
  assert.equal(fs.readFileSync(file,'utf8'),'custom')
  fs.unlinkSync(file)
  await run('register');put(file,'private')
  await assert.rejects(run('unregister'),/已保留/)
  assert.equal(fs.readFileSync(file,'utf8'),'private');assert.equal(registry.user.value,bin)
})

test('用户 PATH 写入失败时，注册与注销都回滚；并发编辑保留',async t=>{
  const {home,bin,system,run,registry,events}=fixture(t)
  const write=system.write,other=path.join(home,'another')
  system.write=async()=>{registry.user=variable(other);throw Error('Path changed')}
  await assert.rejects(run('register'),/Path changed/)
  assert(!fs.existsSync(bin));assert.equal(registry.user.value,other);assert.deepEqual(events,[])
  system.write=write
  await run('register')
  system.write=async()=>{throw Error('denied')}
  await assert.rejects(run('unregister'),/denied/)
  assert((await run('status')).registered);assert.equal(registry.user.value,other+';'+bin)
  assert.deepEqual(events,['user','notify'])
})

test('写入成功但回执丢失时撤销已改动的用户 PATH',async t=>{
  const {bin,system,run,registry}=fixture(t)
  const write=system.write
  system.write=async(before,after)=>{
    await write(before,after)
    system.write=write
    throw Error('lost response')
  }
  await assert.rejects(run('register'),/lost response/)
  assert.deepEqual(registry.user,missing);assert(!fs.existsSync(bin))
})

test('拒绝未知动作、缺失的包入口和异常用户 PATH，不启动任何命令',async t=>{
  const {entry,bin,run,registry,events}=fixture(t)
  for(const action of ['remove','constructor',{},null,undefined])await assert.rejects(run(action),/不支持/)
  registry.user=variable(1,'DWord');await assert.rejects(run('register'),/PATH 类型/)
  registry.user=missing;fs.unlinkSync(entry)
  await assert.rejects(run('register'),/fomp\.cjs/)
  assert(!fs.existsSync(bin));assert.deepEqual(events,[])
})

test('通知超时不重复写 PATH，返回需要重新登录的提示',async t=>{
  const {run,system,events}=fixture(t)
  system.notify=async()=>{throw Error('timeout')}
  const result=await run('register')
  assert(result.registered);assert.match(result.warning,/重新登录/)
  await run('register');assert.deepEqual(events,['user'])
})

test('Windows 隐藏命令行从其他目录执行两个入口，保持工作目录、参数、退出码', {skip:process.platform!=='win32'},async t=>{
  const {home,root,node,entry,registry,run}=fixture(t)
  fs.unlinkSync(node)
  try{fs.linkSync(process.execPath,node)}catch(error){
    if(!['EXDEV','EACCES','EPERM'].includes(error.code))throw error
    fs.copyFileSync(process.execPath,node)
  }
  put(entry,`console.log(JSON.stringify({args:process.argv.slice(2),cwd:process.cwd(),root:__dirname}));process.exitCode=23`)
  const cwd=path.join(home,'工作 区'),{SystemRoot,ComSpec}=process.env
  fs.mkdirSync(cwd);await run('register')
  const env={SystemRoot,ComSpec,Path:registry.user.value,PATHEXT:'.EXE;.CMD'}
  for(const name of ['rf','fomp']){
    const result=spawnSync(ComSpec,['/d','/v:off','/c',`${name} --label "两个 字 & !" --folder "relative path" ""`],
      {cwd,env,encoding:'utf8',windowsVerbatimArguments:true,windowsHide:true})
    assert.equal(result.status,23,result.stderr)
    const fromCommand=JSON.parse(result.stdout)
    assert.equal(fs.realpathSync(fromCommand.cwd),fs.realpathSync(cwd))
    assert.equal(fs.realpathSync(fromCommand.root),fs.realpathSync(root))
    assert.deepEqual(fromCommand.args,['--label','两个 字 & !','--folder','relative path',''])
  }
})
