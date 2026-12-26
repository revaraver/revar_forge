'use strict'
const test=require('node:test')
const assert=require('node:assert/strict')
const fs=require('node:fs'),os=require('node:os'),path=require('node:path')
const {spawn}=require('node:child_process')
const {once}=require('node:events')
const {setTimeout:delay}=require('node:timers/promises')
const {createHash,generateKeyPairSync,sign}=require('node:crypto')
const {digestTree,handoff}=require('./update-install.cjs')
const {prepare,install,hashFile}=require('./update-helper.cjs')
const {join}=path
const api=JSON.stringify(require.resolve('./update-install.cjs'))
const keys=generateKeyPairSync('ed25519')
const publicKey=keys.publicKey.export({type:'spki',format:'pem'})
const sha=bytes=>createHash('sha256').update(bytes).digest('hex')
const json=file=>JSON.parse(fs.readFileSync(file,'utf8'))
const version=dir=>json(join(dir,'package.json')).version
const result=plan=>json(join(plan.dataDir,'client-update-result.json'))
function write(file,value){
  fs.mkdirSync(path.dirname(file),{recursive:true})
  fs.writeFileSync(file,value)
}
function release(dir,version){
  const revision='a'.repeat(40)
  write(join(dir,'package.json'),JSON.stringify({name:'revar_forge',version,main:'desktop.cjs',forgeChannel:'release'}))
  write(join(dir,'.forge-standalone'),revision+'\n')
  const lock=join(dir,'runtime/lock.json')
  write(join(dir,'runtime/node/node.exe'),'node')
  write(join(dir,'resources/app/package.json'),JSON.stringify({name:'revar_forge',version,main:'launch.cjs'}))
  for(const name of ['revar_forge.exe','desktop.cjs','backend/locations.cjs','resources/app/launch.cjs','dist-v2/index.html','runtime/omp/fomp.exe']){
    write(join(dir,name),version)
  }
  fs.mkdirSync(join(dir,'plugins'),{recursive:true})
  write(lock,JSON.stringify({revision,nodeSha256:sha('node'),managedRoots:fs.readdirSync(dir)}))
}
async function fixture(t){
  const base=fs.realpathSync.native(fs.mkdtempSync(join(os.tmpdir(),'forge-update-')))
  t.after(()=>fs.promises.rm(base,{force:true,recursive:true,maxRetries:10,retryDelay:50}))
  const root=join(base,'我的 Forge'),work=fs.mkdtempSync(join(base,'.revar-forge-update-'))
  const stage=join(work,'revar_forge'),dataDir=join(base,'用户 自定义','data')
  release(root,'0.3.0');release(stage,'0.4.0')
  write(join(dataDir,'draft'),'private')
  const archive=Buffer.from('archive bytes'),file='revar_forge-v0.4.0-windows-x64.zip'
  write(join(work,'package.zip'),archive)
  const manifest={version:'0.4.0',file,size:archive.length,sha256:sha(archive)}
  manifest.signature=sign(null,Buffer.from(JSON.stringify(Object.values(manifest))),keys.privateKey).toString('base64')
  const plan={root,dataDir,work,stage,manifest,publicKey,digest:await digestTree(stage)}
  plan.ids=prepare(plan).ids
  return plan
}

// Run small, headless clients in the selected program directory. The new client
// uses the same token and per-PID acknowledgement as the mounted main window.
async function switchClient(plan,behavior='mount',launches=[],options={}){
  const children=[]
  function start(exe,args,options){
    launches.push(version(plan.root))
    assert.equal(exe,join(plan.root,'revar_forge.exe'))
    assert.equal(options.windowsHide,false,'安装和回滚都必须允许桌面显示')
    const hidden={...options,windowsHide:true}
    if(behavior==='missing'&&options.env.FORGE_UPDATE_TOKEN)return spawn(join(plan.root,'missing.exe'),args,hidden)
    const script=`
      const fs=require('node:fs'),path=require('node:path')
      const profile=process.env.FORGE_PRIVATE_ROOT,data=path.join(profile,'data')
      const version=require('./package.json').version
      fs.writeFileSync(path.join(data,version+'.json'),JSON.stringify({version,cwd:process.cwd(),profile}))
      if(version===${JSON.stringify(plan.manifest.version)}){
        switch(${JSON.stringify(behavior)}){
          case 'mount':
            fs.writeFileSync(path.join(data,'broker.json'),'new')
            require(${api}).confirmStartup(data)
            break
          case 'exit':process.exit(8);break
          case 'running':setTimeout(()=>{},500);break
          case 'broker':fs.writeFileSync(path.join(data,'broker.json'),'busy');process.exit(9)
        }
      }`
    const child=spawn(process.execPath,['-e',script],hidden)
    children.push(child)
    return child
  }
  try{return await install(plan,{start,timeout:behavior==='running'?0:5000,...options})}
  finally{
    for(const child of children){
      if(child.exitCode!==null||child.signalCode!==null)continue
      child.ref()
      await once(child,'exit')
    }
  }
}
for(const behavior of ['mount','exit'])test(`独立改名助手处理${behavior==='mount'?'安装':'失败回滚'}，桌面由发起安装的进程启动`,{skip:process.platform!=='win32'},async t=>{
  const {openElevation}=require('./update-elevation.cjs')
  const plan=await fixture(t),previous=plan.root+'.previous-'+require('node:crypto').randomUUID()
  const elevation=await openElevation({root:plan.root,stage:plan.stage,previous},{launch:spawn})
  const launches=[]
  try{
    const saved=await switchClient(plan,behavior,launches,{previous,elevation})
    if(behavior==='mount'){
      assert.equal(saved,previous)
      assert.equal(version(previous),'0.3.0')
      assert.equal(version(plan.root),'0.4.0')
      assert.deepEqual(launches,['0.4.0'])
    }else{
      assert.equal(saved,null)
      original(plan)
      assert.deepEqual(launches,['0.4.0','0.3.0'])
    }
  }finally{elevation.close()}
})

test('提权助手在移走原目录后断开，普通权限可恢复原版',async t=>{
  const plan=await fixture(t),backup=plan.root+'.previous-test'
  const elevation={async move(from,to){
    if(from!==plan.root)throw Error('安装助手已断开')
    fs.renameSync(from,to)
  }}
  const saved=await switchClient(plan,'mount',[],{previous:backup,elevation})
  assert.equal(saved,null)
  original(plan)
  assert.equal(fs.existsSync(backup),false)
})

function original(plan){
  assert.equal(version(plan.root),'0.3.0')
  assert.equal(version(plan.stage),'0.4.0')
  assert.equal(result(plan).ok,false)
  assert.equal(json(join(plan.dataDir,'0.3.0.json')).cwd,plan.root)
  assert.equal(fs.readFileSync(join(plan.dataDir,'draft'),'utf8'),'private')
}

test('不能把上一版移动到指定的其他目录',async t=>{
  const plan=await fixture(t),other=join(path.dirname(plan.root),'其他目录')
  fs.mkdirSync(other)
  await assert.rejects(switchClient(plan,'mount',[],{previous:join(other,'backup')}),/备份/)
  assert.equal(version(plan.root),'0.3.0')
  assert.deepEqual(fs.readdirSync(other),[])
})

test('切换后备份被替换为联接，不通过联接迁移外加文件',async t=>{
  const plan=await fixture(t),previous=plan.root+'.previous-test',saved=previous+'-saved'
  write(join(plan.root,'个人文件'),'保留')
  const elevation={async move(from,to){
    fs.renameSync(from,to)
    if(from===plan.stage){
      fs.renameSync(previous,saved)
      fs.symlinkSync(saved,previous,'junction')
    }
  }}
  const launches=[]
  assert.equal(await switchClient(plan,'mount',launches,{previous,elevation}),null)
  assert.equal(fs.readFileSync(join(saved,'个人文件'),'utf8'),'保留')
  assert.equal(version(plan.root),'0.4.0')
  assert.deepEqual(launches,[])
  assert.match(result(plan).message,/链接/)
})

test('回滚时暂存父目录被替换，普通权限重试也不能将程序移进其他目录',async t=>{
  const plan=await fixture(t),other=join(path.dirname(plan.root),'其他目录')
  fs.mkdirSync(other)
  const elevation={async move(from,to){
    if(to===plan.stage)throw Error('拒绝通过联接回滚')
    fs.renameSync(from,to)
    if(from===plan.stage){
      fs.renameSync(plan.work,plan.work+'-old')
      fs.symlinkSync(other,plan.work,'junction')
    }
  }}
  assert.equal(await switchClient(plan,'exit',[],{elevation}),null)
  assert.deepEqual(fs.readdirSync(other),[])
  assert.equal(version(plan.root),'0.4.0')
  assert.match(result(plan).message,/链接/)
})

test('显式降级保留原目录，旧版本启动失败时回滚到新版',async t=>{
  for(const behavior of ['mount','exit']){
    const plan=await fixture(t)
    release(plan.root,'0.4.1')
    plan.ids=prepare(plan).ids
    await assert.rejects(handoff(plan),/安装方向/)
    write(join(plan.root,'runtime/node/node.exe'),'unexpected')
    await assert.rejects(handoff({...plan,downgrade:true}),/固定 Node/)
    write(join(plan.root,'runtime/node/node.exe'),'node')
    const previous=await switchClient(plan,behavior)
    if(behavior==='mount'){
      assert.equal(version(previous),'0.4.1')
      assert.equal(version(plan.root),'0.4.0')
    }else{
      assert.equal(previous,null)
      assert.equal(version(plan.root),'0.4.1')
    }
    assert.equal(fs.readFileSync(join(plan.dataDir,'draft'),'utf8'),'private')
  }
})

test('整目录切换，原路径重启并保留上一版与外置用户数据',async t=>{
  const plan=await fixture(t)
  write(join(plan.root,'backend/retired.cjs'),'old only')
  const launches=[]
  const previous=await switchClient(plan,'mount',launches)
  assert.deepEqual(launches,['0.4.0'])
  assert.equal(fs.readFileSync(join(plan.dataDir,'broker.json'),'utf8'),'new')
  assert.equal(version(plan.root),'0.4.0')
  assert.equal(version(previous),'0.3.0')
  assert.equal(fs.readFileSync(join(previous,'backend/retired.cjs'),'utf8'),'old only')
  assert(!fs.existsSync(join(plan.root,'backend/retired.cjs')))
  assert(!fs.existsSync(plan.stage))
  assert.deepEqual(json(join(plan.dataDir,'0.4.0.json')),{version:'0.4.0',cwd:plan.root,profile:path.dirname(plan.dataDir)})
  assert.equal(fs.readFileSync(join(plan.dataDir,'draft'),'utf8'),'private')
  assert.equal(result(plan).ok,true)
  assert.equal(result(plan).version,'0.4.0')
  assert(result(plan).message.includes(previous))
})

const extraDir='revar_forge-magpie-plugins-v0.3.2-r2'
for(const behavior of ['mount','exit'])test('保留根目录外加文件、插件包和嵌套数据 '+behavior,async t=>{
  const plan=await fixture(t)
  const names=[extraDir+'/adapter/data/settings.json','我的笔记.txt','workspace/logs/file.log']
  for(const name of names)write(join(plan.root,name),name)
  fs.mkdirSync(join(plan.root,'空目录'))
  const identity=fs.statSync(join(plan.root,extraDir),{bigint:true}).ino
  const previous=await switchClient(plan,behavior)
  if(behavior==='exit'){
    original(plan)
    assert.equal(await digestTree(plan.stage),plan.digest)
  }else{
    assert.equal(version(plan.root),'0.4.0')
    assert.equal(version(previous),'0.3.0')
    assert(!fs.existsSync(join(previous,extraDir)))
  }
  assert.equal(fs.statSync(join(plan.root,extraDir),{bigint:true}).ino,identity)
  assert(fs.statSync(join(plan.root,'空目录')).isDirectory())
  for(const name of names)assert.equal(fs.readFileSync(join(plan.root,name),'utf8'),name)
})

test('新版新增同名目录保留旧文件并告知备份位置',async t=>{
  const plan=await fixture(t)
  write(join(plan.root,'assets'),'私人文件')
  write(join(plan.stage,'assets/app.txt'),'新版')
  plan.digest=await digestTree(plan.stage)
  const previous=await switchClient(plan)
  assert.equal(fs.readFileSync(join(previous,'assets'),'utf8'),'私人文件')
  assert.equal(fs.readFileSync(join(plan.root,'assets/app.txt'),'utf8'),'新版')
  assert(result(plan).message.includes(previous))
  assert.match(result(plan).message,/同名.*assets/)
})

test('Windows 暂时拒绝原目录改名后可继续安装，额外目录原位保留',async t=>{
  const plan=await fixture(t)
  write(join(plan.root,extraDir,'note'),'保留')
  const rename=fs.renameSync
  let busy=true
  t.mock.method(fs,'renameSync',(from,to)=>{
    if(from===plan.root&&busy){
      busy=false
      throw Object.assign(Error('in use'),{code:'EPERM',syscall:'rename'})
    }
    return rename(from,to)
  })
  const previous=await switchClient(plan)
  assert.equal(version(previous),'0.3.0')
  assert.equal(version(plan.root),'0.4.0')
  assert.equal(fs.readFileSync(join(plan.root,extraDir,'note'),'utf8'),'保留')
})

test('短暂等待时新后台出现则停止切换',async t=>{
  const plan=await fixture(t),rename=fs.renameSync
  t.mock.method(fs,'renameSync',(from,to)=>{
    if(from===plan.root){
      write(join(plan.dataDir,'broker.json'),'active')
      throw Object.assign(Error('in use'),{code:'EBUSY',syscall:'rename'})
    }
    return rename(from,to)
  })
  assert.equal(await switchClient(plan),null)
  assert.equal(version(plan.root),'0.3.0')
  assert.match(result(plan).message,/后台/)
})

test('保留过程中有文件被占用时撤回已迁移项',async t=>{
  const plan=await fixture(t)
  for(const name of ['a.txt','b.txt'])write(join(plan.root,name),name)
  const rename=fs.renameSync
  t.mock.method(fs,'renameSync',(from,to)=>{
    if(to===join(plan.root,'b.txt'))throw Error('占用 b.txt')
    return rename(from,to)
  })
  await switchClient(plan)
  original(plan)
  assert.match(result(plan).message,/占用 b.txt/)
  for(const name of ['a.txt','b.txt'])assert.equal(fs.readFileSync(join(plan.root,name),'utf8'),name)
  assert.equal(await digestTree(plan.stage),plan.digest)
})
test('新客户端无法创建进程时恢复原路径，不依赖子进程退出事件',async t=>{
  const plan=await fixture(t)
  await switchClient(plan,'missing')
  original(plan)
  assert.match(result(plan).message,/ENOENT/)
})
test('新客户端在挂载前退出，回滚两个目录并重新启动原版本',async t=>{
  const plan=await fixture(t)
  const launches=[]
  assert.equal(await switchClient(plan,'exit',launches),null)
  assert.deepEqual(launches,['0.4.0','0.3.0'])
  original(plan)
  assert.match(result(plan).message,/界面就绪前退出/)
  assert.equal(await digestTree(plan.stage),plan.digest)
})
for(const behavior of ['running','broker'])test(`启动失败但仍有${behavior==='running'?'活动客户端':'后台'}时不移动目录`,async t=>{
  const plan=await fixture(t)
  await switchClient(plan,behavior)
  assert.equal(result(plan).ok,false)
  assert.equal(version(plan.root),'0.4.0')
  assert(!fs.existsSync(join(plan.dataDir,'0.3.0.json')))
  const backup=fs.readdirSync(path.dirname(plan.root)).find(name=>name.includes('.previous-'))
  assert.equal(version(join(path.dirname(plan.root),backup)),'0.3.0')
})
for(const name of ['broker.json','desktop/lockfile','desktop/SingletonLock'])test('安装前出现占用即中止 '+name,async t=>{
  const plan=await fixture(t)
  write(join(plan.dataDir,name),'busy')
  const launches=[]
  await switchClient(plan,'mount',launches)
  assert.deepEqual(launches,[])
  assert.equal(version(plan.root),'0.3.0')
  assert.equal(version(plan.stage),'0.4.0')
  assert.equal(result(plan).ok,false)
  assert.equal(fs.readFileSync(join(plan.dataDir,name),'utf8'),'busy')
  assert(!fs.existsSync(join(plan.dataDir,'0.4.0.json')))
})
for(const [label,change] of [
  ['替换等长脚本',p=>write(join(p.stage,'backend/locations.cjs'),'0.5.0')],
  ['增加空目录',p=>fs.mkdirSync(join(p.stage,'backend','added'))],
  ['增加文件',p=>write(join(p.stage,'resources/app/extra.cjs'),'extra')],
  ['替换下载文件',p=>write(join(p.work,'package.zip'),'archive BYTES')]
])test('等待期间'+label+'不能安装',async t=>{
  const plan=await fixture(t)
  change(plan)
  // Even when a ZIP is changed before handoff its signed hash must match.
  plan.ids=prepare(plan).ids
  await switchClient(plan)
  original(plan)
  assert.match(result(plan).message,/已变化/)
})

test('交接拒绝伪造清单、非固定 Node、开发目录及内置或联接的数据根',async t=>{
  const plan=await fixture(t)
  await assert.rejects(handoff({...plan,manifest:{...plan.manifest,size:1}}),/签名/)
  const node=join(plan.root,'runtime/node/node.exe')
  write(node,'modified')
  await assert.rejects(handoff(plan),/固定 Node/)
  assert(!fs.existsSync(join(plan.work,'node.exe')))
  for(const name of ['.git','revar_forge-data','.forge-update','plugins/extra/data']){
    const dir=join(plan.root,name)
    fs.mkdirSync(dir,{recursive:true})
    await assert.rejects(handoff(plan),/源码|用户数据|未识别/)
    fs.rmdirSync(dir)
  }
  const dir=join(plan.root,'private','data')
  fs.mkdirSync(dir,{recursive:true})
  await assert.rejects(handoff({...plan,dataDir:dir}),/分开/)
  const alias=join(path.dirname(plan.root),'profile-link')
  fs.symlinkSync(path.dirname(dir),alias,'junction')
  await assert.rejects(handoff({...plan,dataDir:join(alias,'data')}),/分开/)
  assert.equal(version(plan.root),'0.3.0')
})
test('增量交接同时绑定已安装版本和重建目录，不能偷换任一项',async t=>{
  const plan=await fixture(t)
  const {signedBytes,deltaName}=require('./update-fetch.cjs')
  const signed=(from,tree)=>{
    const fields={...plan.manifest,from,tree,fullSha256:sha('full'),file:deltaName(plan.manifest.version,from)}
    return {...fields,signature:sign(null,signedBytes(fields),keys.privateKey).toString('base64')}
  }
  const valid=signed('0.3.0',plan.digest)
  await assert.rejects(handoff({...plan,manifest:{...valid,tree:sha('other')}}),/签名/)
  await assert.rejects(handoff({...plan,manifest:signed('0.3.1',plan.digest)}),/原版本/)
  await assert.rejects(handoff({...plan,manifest:signed('0.3.0',sha('other'))}),/目标目录/)
  assert(!fs.existsSync(join(plan.work,'node.exe')))
  assert.equal(version(plan.root),'0.3.0')
  assert.equal(fs.readFileSync(join(plan.dataDir,'draft'),'utf8'),'private')
})

test('本机 Stable 交接允许先还原签名基线再增量升级，拒绝错版基线和单独同版覆盖',async t=>{
  const plan=await fixture(t),current=version(plan.root)
  const {baseBytes,BASE_FILE,signedBytes,deltaName}=require('./update-fetch.cjs')
  const lock=join(plan.root,'runtime/lock.json')
  write(lock,JSON.stringify({...json(lock),localBuild:true}))
  function base(version){
    const record={version,file:BASE_FILE,size:4,sha256:sha('base')}
    return {...record,signature:sign(null,baseBytes(record),keys.privateKey).toString('base64')}
  }
  const delta={...plan.manifest,from:current,file:deltaName(plan.manifest.version,current),tree:plan.digest,fullSha256:sha('full')}
  delta.signature=sign(null,signedBytes(delta),keys.privateKey).toString('base64')
  const upgrade=first=>handoff({...plan,manifest:delta,steps:[first,delta]})
  await assert.rejects(upgrade(base('0.3.1')),/正式基线/)
  await assert.rejects(upgrade({...base(current),size:1}),/签名/)
  write(join(plan.root,'runtime/node/node.exe'),'unexpected')
  await assert.rejects(upgrade(base(current)),/固定 Node/)
  release(plan.stage,current)
  await assert.rejects(handoff({...plan,manifest:base(current)}),/安装方向/)
  assert.equal(version(plan.root),current)
})

test('目录摘要拒绝指向外部数据的联接和硬链接',async t=>{
  const plan=await fixture(t),link=join(plan.stage,'backend','linked')
  fs.symlinkSync(plan.dataDir,link,'junction')
  await assert.rejects(digestTree(plan.stage),/链接/)
  fs.unlinkSync(link)
  fs.linkSync(join(plan.dataDir,'draft'),link)
  await assert.rejects(digestTree(plan.stage),/链接/)
  assert.equal(fs.readFileSync(join(plan.dataDir,'draft'),'utf8'),'private')
})

async function pinNode(plan){
  const node=join(plan.root,'runtime/node/node.exe'),lock=join(plan.root,'runtime/lock.json')
  fs.copyFileSync(process.execPath,node)
  fs.chmodSync(node,0o755)
  write(lock,JSON.stringify({...json(lock),nodeSha256:await hashFile(node)}))
}

test('独立安装助手取消授权后已释放锁与副本，立即复用同一下载重试',{skip:process.platform!=='win32',timeout:20000},async t=>{
  const plan=await fixture(t)
  await pinNode(plan)
  // Run both copied modules outside the source tree. Substitute only the
  // PowerShell child, and point SystemRoot at a fixture with no PowerShell.
  fs.mkdirSync(join(path.dirname(plan.work),'System32'))
  const cancel=`
    const cp=require('node:child_process'),spawn=cp.spawn,env={...process.env}
    process.env.SystemRoot=require('node:path').dirname(process.cwd())
    cp.spawn=(exe,args,options)=>{
      require('node:assert/strict').equal(require('node:path').basename(exe),'powershell.exe')
      const child=spawn(process.execPath,['-e','process.stdin.resume();process.stdin.on("end",()=>process.exit(1223))'],{...options,env})
      setTimeout(()=>{},250)
      return child
    }
    require('node:module').runMain(process.argv[1])`
  const host=spawn(process.execPath,['-e',`
    const cp=require('node:child_process'),spawn=cp.spawn
    cp.spawn=(node,args,options)=>spawn(node,['-e',${JSON.stringify(cancel)},...args],options)
    process.on('message',async plan=>{
      try{await require(${api}).handoff({...plan,temporaryElevation:true});process.send('unexpected install')}
      catch(error){process.send(error.message)}
    })`],{cwd:plan.work,windowsHide:true,stdio:['ignore','ignore','inherit','ipc']})
  const exited=once(host,'exit')
  try{
    for(let attempt=0;attempt<2;attempt++){
      const reply=once(host,'message')
      host.send(plan)
      assert.match((await reply)[0],/已取消管理员授权/)
      assert.equal(fs.existsSync(plan.root+'.update.lock'),false)
      assert.deepEqual(fs.readdirSync(plan.work).sort(),['package.zip','revar_forge'])
      assert.equal(version(plan.root),'0.3.0')
      assert.equal(version(plan.stage),'0.4.0')
      assert.equal(fs.readFileSync(join(plan.dataDir,'draft'),'utf8'),'private')
    }
  }finally{
    if(host.connected)host.disconnect()
    await exited
  }
})

test('真实脱离助手先交接再等待宿主退出，随后拦截新后台', {timeout:20000},async t=>{
  const plan=await fixture(t)
  await pinNode(plan)
  const host=spawn(process.execPath,['-e',`
    process.on('message',async plan=>{
      try{process.send({pid:await require(${api}).handoff(plan)})}
      catch(error){process.send({error:error.message})}
    })`],{cwd:plan.work,windowsHide:true,stdio:['ignore','ignore','inherit','ipc']})
  const exited=once(host,'exit')
  let pid
  try{
    const response=once(host,'message')
    host.send(plan)
    const [reply]=await response
    assert.ifError(reply.error)
    assert(reply.pid>0)
    pid=reply.pid
    assert(fs.existsSync(plan.root+'.update.lock'))
    assert.equal(version(plan.root),'0.3.0')
    write(join(plan.dataDir,'broker.json'),'new broker')
  }finally{if(host.connected)host.disconnect()}
  assert.equal((await exited)[0],0)
  const end=performance.now()+8000
  // The lock is released before Windows closes the copied node.exe image.
  for(;;){
    try{process.kill(pid,0)}catch(error){if(error.code==='ESRCH')break;throw error}
    if(performance.now()>=end)assert.fail('脱离安装助手未退出')
    await delay(50)
  }
  assert(!fs.existsSync(plan.root+'.update.lock'))
  assert.equal(version(plan.root),'0.3.0')
  assert.equal(result(plan).ok,false)
  assert.match(result(plan).message,/后台/)
  assert.equal(fs.readFileSync(join(plan.dataDir,'broker.json'),'utf8'),'new broker')
})
