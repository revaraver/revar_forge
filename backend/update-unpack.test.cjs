'use strict'
const test=require('node:test')
const assert=require('node:assert/strict')
const fs=require('node:fs')
const os=require('node:os')
const path=require('node:path')
const {createHash}=require('node:crypto')
const {crc32,deflateRawSync}=require('node:zlib')
const {unpackRelease}=require('./update-unpack.cjs')

// In-memory ZIP records allow names and file types that Windows cannot create.
function zip(records){
  const files=[],directory=[]
  let offset=0
  for(const [name,value='',attributes=0] of records){
    const filename=Buffer.from(name),data=Buffer.from(value),body=value?deflateRawSync(data):data
    const local=Buffer.alloc(30)
    local.writeUInt32LE(0x04034b50)
    local.writeUInt16LE(20,4)
    local.writeUInt16LE(0x800,6)
    local.writeUInt16LE(value?8:0,8)
    local.writeUInt32LE(crc32(data),14)
    local.writeUInt32LE(body.length,18)
    local.writeUInt32LE(data.length,22)
    local.writeUInt16LE(filename.length,26)
    const central=Buffer.alloc(46)
    central.writeUInt32LE(0x02014b50)
    central.writeUInt16LE(0x314,4)
    local.copy(central,6,4)
    central.writeUInt32LE(attributes,38)
    central.writeUInt32LE(offset,42)
    files.push(local,filename,body)
    directory.push(central,filename)
    offset+=local.length+filename.length+body.length
  }
  const index=Buffer.concat(directory),end=Buffer.alloc(22)
  end.writeUInt32LE(0x06054b50)
  end.writeUInt16LE(records.length,8)
  end.writeUInt16LE(records.length,10)
  end.writeUInt32LE(index.length,12)
  end.writeUInt32LE(offset,16)
  return Buffer.concat([...files,index,end])
}

const version='0.3.0',revision='a'.repeat(40)
function release(){
  const pkg={name:'revar_forge',version}
  const files={
    '.forge-standalone':revision+'\n',
    'package.json':JSON.stringify({...pkg,main:'desktop.cjs'}),
    'resources/app/package.json':JSON.stringify({...pkg,main:'launch.cjs'}),
    'dist-v2/index.html':'<script type="module" src="./assets/index-1.js"></script><link rel="stylesheet" href="./assets/app.css">',
    'dist-v2/assets/index-1.js':'throw Error("更新时不应执行")',
    'dist-v2/assets/app.css':'body{}',
    'desktop.cjs':'throw Error("更新时不应执行")','preload.cjs':'preload','panel-preload.cjs':'panel',
    'backend/locations.cjs':'locations','backend/engine.cjs':'engine','backend/client.cjs':'client','backend/daemon.cjs':'daemon',
    'resources/app/launch.cjs':'launch','revar_forge.exe':'desktop','resources.pak':'resources','icudtl.dat':'icu',
    'v8_context_snapshot.bin':'v8','locales/en-US.pak':'locale','node_modules/diff/libcjs/index.js':'diff',
    'node_modules/diff/package.json':'{}','node_modules/node-pty/package.json':'{}',
    'node_modules/node-pty/lib/index.js':'pty','node_modules/node-pty/prebuilds/win32-x64/conpty.node':'conpty',
    'plugins/local-comfyui/templates/voices.json':'[]',
    'plugins/desktop-context/sidecars/context/sidecar.json':'{"has_web_ui":true}',
    'plugins/project-archive/sidecars/projects/index.html':'<main>Projects</main>'
  }
  const engine=(name,value)=>{
    files['runtime/'+name]=value
    return createHash('sha256').update(value).digest('hex')
  }
  files['runtime/lock.json']=JSON.stringify({revision,executable:'fomp.exe',storage:'sqlite-primary',
    sha256:engine('omp/fomp.exe','engine bytes'),nodeSha256:engine('node/node.exe','node bytes'),
    policySha256:engine('pinned.yml','policy'),extensionSha256:engine('forge-compaction.ts','extension')})
  return files
}
function fixture(t,files,extra=[]){
  const work=fs.mkdtempSync(path.join(os.tmpdir(),"Forge's 更新 [1] "))
  t.after(()=>fs.promises.rm(work,{recursive:true,force:true,maxRetries:3}))
  const entries=Object.entries(files).map(([name,data])=>['revar_forge/'+name,data,0x81a40000])
  const bytes=zip([['revar_forge/','',0x41ed0010],...entries,['revar_forge/backend/','',0x10],...extra])
  fs.writeFileSync(path.join(work,'package.zip'),bytes)
  return {work,manifest:{version,size:bytes.length}}
}

const windows={skip:process.platform!=='win32',concurrency:4}
test('从带空格与非 ASCII 字符的工作目录解包，保留主包及完整运行时',windows,async t=>{
  const files=release()
  files.Notice='Gemma is provided under and subject to the Gemma Terms of Use found at gemma.ai/resources/terms\n'
  const args=fixture(t,files)
  const root=await unpackRelease(args)
  assert.equal(root,path.join(args.work,'revar_forge'))
  assert.deepEqual(fs.readdirSync(args.work).sort(),['package.zip','revar_forge'])
  for(const [name,data] of Object.entries(files))assert.equal(fs.readFileSync(path.join(root,name),'utf8'),data,name)
})

test('在写入首个文件前拒绝危险条目与用户数据',windows,async t=>{
  const cases=[
    ['额外顶层目录',['other/program']],['绝对路径',['/revar_forge/backend/file']],
    ['穿越',['revar_forge/backend/../../outside.txt']],['盘符',['revar_forge/C:/file']],
    ['反斜杠',['revar_forge/backend/..\\..\\outside.txt']],['空路径段',['revar_forge/backend//index']],
    ['备用数据流',['revar_forge/backend/app.cjs:stream']],['设备名',['revar_forge/backend/NuL .cjs']],
    ['设备数字别名',['revar_forge/backend/COM¹.log']],['尾点',['revar_forge/backend/bad.']],
    ['短文件名',['revar_forge/backend/LOCA~1.CJS']],['符号链接',['revar_forge/backend/link','../../outside',0xa1ff0000]],
    ['重解析点',['revar_forge/backend/link/','',0x410]],['重复文件',['revar_forge/backend/engine.cjs','new']],
    ['大小写冲突',['revar_forge/backend/ENGINE.cjs','new']],['父目录大小写冲突',['revar_forge/plugins/Dir/a'],['revar_forge/plugins/dir/b']],
    ['父路径是文件',['revar_forge/backend/engine.cjs/sub']],['隐式目录被文件覆盖',['revar_forge/plugins/sub/a'],['revar_forge/plugins/sub']],
    ['覆盖桌面入口',['revar_forge/resources/app.asar']],['更新钩子',['revar_forge/.forge-update/launch.cjs']],
    ['通知文件大小写错误',['revar_forge/NOTICE']],['通知文件带扩展名',['revar_forge/Notice.txt']],
    ['伪装成通知的程序',['revar_forge/Notice.exe']],['通知文件被用作目录',['revar_forge/Notice/desktop.cjs']],
    ['独立数据',['revar_forge/revar_forge-data/data/a']],
    ['内嵌会话',['revar_forge/runtime/sessions/a']],['用户配置',['revar_forge/plugins/tool/.env']],
    ['插件本地配置',['revar_forge/plugins/tool/local.json']],['引擎本地配置',['revar_forge/runtime/node/config.json']],
    ['数据库日志',['revar_forge/plugins/tool/agent.db-wal']],
    ['面板目录丢失插件前缀',['revar_forge/sidecars/context/sidecar.json']],
    ['面板内的私有会话',['revar_forge/plugins/tool/sidecars/p1/data/sessions/item']]
  ]
  await Promise.all(cases.map(([label,...extra])=>t.test(label,async sub=>{
    const args=fixture(sub,release(),extra)
    await assert.rejects(unpackRelease(args),/更新包解压失败/)
    assert.deepEqual(fs.readdirSync(path.join(args.work,'revar_forge')),[])
    assert.equal(fs.existsSync(path.join(args.work,'outside.txt')),false)
  })))
})

test('解包后拒绝版本、入口、资源、标记及固定引擎内容不符的包',windows,async t=>{
  const cases=[
    ['package.json',JSON.stringify({name:'revar_forge',version:'0.2.9',main:'desktop.cjs'}),/版本/],
    ['resources/app/package.json',JSON.stringify({name:'revar_forge',version,main:'other.cjs'}),/入口/],
    ['revar_forge.exe','',/revar_forge\.exe/],['backend/daemon.cjs',undefined,/daemon\.cjs/],
    ['node_modules/node-pty/prebuilds/win32-x64/conpty.node',undefined,/conpty\.node/],
    ['dist-v2/assets/index-1.js',undefined,/index-1\.js/],['dist-v2/assets/app.css',undefined,/app\.css/],
    ['.forge-standalone','b'.repeat(40),/引擎标记/],['runtime/omp/fomp.exe','bad binary',/引擎校验/],
    ['runtime/node/node.exe','bad node',/引擎校验/],['runtime/pinned.yml','bad policy',/引擎校验/],
    ['runtime/forge-compaction.ts','bad extension',/引擎校验/]
  ]
  await Promise.all(cases.map(([name,data,pattern])=>t.test(name,async sub=>{
    const files=release()
    if(data===undefined)delete files[name]
    else files[name]=data
    await assert.rejects(unpackRelease(fixture(sub,files)),pattern)
  })))
})

test('拒绝已存在的目标目录联接，不覆盖外部文件',windows,async t=>{
  const args=fixture(t,release())
  const outside=fs.mkdtempSync(path.join(os.tmpdir(),'forge-outside-'))
  t.after(()=>fs.promises.rm(outside,{recursive:true,force:true}))
  fs.symlinkSync(outside,path.join(args.work,'revar_forge'),'junction')
  await assert.rejects(unpackRelease(args),{code:'EEXIST'})
  assert.deepEqual(fs.readdirSync(outside),[])
})
