'use strict'
const test = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')
const {scanFiles,cleanFiles} = require('./storage-files.cjs')

const local = 'home/AppData/Local'
const dx = `${local}/NVIDIA/DXCache`, gl = `${local}/NVIDIA/GLCache`
const npm = `${local}/npm-cache/_cacache`
const profile = 'home/.omp/run/daemons/0123456789abcdef/omp.browser.headless.profile'
const browser = profile+'/Default'
const old = new Date('2024-01-01T00:00:00Z')
const selection = ({id,token}) => ({id,token})

function fixture(t) {
  const base = fs.mkdtempSync(path.join(os.tmpdir(),'forge-storage-'))
  t.after(()=>fs.rmSync(base,{recursive:true,force:true,maxRetries:5}))
  const root = path.join(base,'private')
  const at = rel=>path.join(root,rel)
  const write = (rel,content='x',mtime=old)=>{
    const file = at(rel)
    fs.mkdirSync(path.dirname(file),{recursive:true})
    fs.writeFileSync(file,content)
    fs.utimesSync(file,mtime,mtime)
    return file
  }
  const cache = rel=>scanFiles(root).caches.find(row=>row.path === at(rel))
  return {root,at,write,cache}
}

test('按所属目录统计文件大小，数据库包含侧文件，缓存和备份不重复计入总量', t=>{
  const {root,at,write} = fixture(t)
  const groups = {
    conversations:['data/conversations.sqlite','data/conversations.sqlite-wal','data/conversations.sqlite-shm'],
    changes:['data/changes.sqlite','data/changes.sqlite-wal'],
    'search-index':['data/search-index/agy.sqlite','data/search-index/hermes.sqlite-wal'],
    runtime:['data/runtime/sessions/p/session.jsonl','data/runtime/blobs/image'],
    data:['data/desktop/Local Storage/drafts','data/changes.sqlite.bak','data/plugin-runtime/package.json'],
    resources:['home/.omp/agent/resources/model.bin'],
    sessions:['home/.omp/agent/sessions/original.jsonl'],
    blobs:['home/.omp/agent/blobs/original'],
    tools:['home/.bun/bin/tool.exe',gl+'/shaders/a'],
    omp:['home/.omp/agent/settings.json'],
    workspace:['workspace/.cache/video','workspace/demo.md'],
    backups:['backups/第一批/nested/a','backups/第一批/b','backups/第二批/c','backups/index.json'],
    other:['root.txt'],
  }
  let total = 0
  for (const paths of Object.values(groups)) for (const rel of paths) {
    write(rel,rel)
    total += Buffer.byteLength(rel)
  }
  fs.mkdirSync(at('backups/空目录'))
  const report = scanFiles(root)
  assert.equal(report.root,root)
  assert.equal(report.skipped,0)
  assert.equal(typeof report.freeBytes,'number')
  assert.ok(report.freeBytes >= 0)
  assert.equal(report.totalBytes,total)
  assert.equal(report.groups.reduce((sum,g)=>sum+g.bytes,0),total)
  for (const [id,paths] of Object.entries(groups)) {
    const group = report.groups.find(row=>row.id === id)
    assert.equal(group.files,paths.length)
    assert.equal(group.bytes,Buffer.byteLength(paths.join('')))
    assert.ok(fs.statSync(group.path).isDirectory())
  }
  assert.equal(report.groups.find(row=>row.id === 'changes').path,at('data'))
  assert.deepEqual(report.caches.map(c=>c.path),[at(gl)])
  assert.deepEqual(report.backups.map(b=>[b.label,b.files,b.path]),[
    ['第一批',2,at('backups/第一批')],['第二批',1,at('backups/第二批')],['空目录',0,at('backups/空目录')],
  ])
})

test('工作区仅列出指定层级中合计达到 64 MiB 的目录，核对项不能清理且不重复计入总量', t=>{
  const {root,write,at} = fixture(t)
  const limit = 64 * 1024 * 1024
  let total = 0
  function sparse(rel,bytes) {
    const file = write('workspace/'+rel,'')
    fs.truncateSync(file,bytes)
    total += bytes
  }
  sparse('.cache/vork-trial/only.bin',limit-1)
  sparse('.cache/vork-trial/nested/data',1)
  sparse('.cache/blender/tool',limit+1)
  sparse('.cache/rustup/tool',limit-1)
  sparse('.cache/direct.bin',limit)
  sparse('desktop/bin/Release/tool',limit+2)
  sparse('desktop/obj/generated',limit+3)
  sparse('bin/data',limit+4)
  sparse('obj/data',limit+5)
  sparse('other/deep/bin/tool',limit)
  sparse('assets/model',limit)
  const report = scanFiles(root)
  assert.deepEqual(report.review.map(row=>[row.label,row.bytes,row.files]),[
    ['obj',limit+5,1],['bin',limit+4,1],['desktop/obj',limit+3,1],['desktop/bin',limit+2,1],
    ['.cache/blender',limit+1,1],['.cache/vork-trial',limit,2],
  ])
  assert.equal(report.totalBytes,total)
  assert.equal(report.groups.find(row=>row.id === 'workspace').bytes,total)
  assert.deepEqual(report.caches,[])
  for (const row of report.review) {
    assert.equal(row.path,at('workspace/'+row.label))
    assert.throws(()=>cleanFiles(root,[{id:row.id,token:'0'.repeat(64)}]),/未知/)
  }
  assert.equal(fs.statSync(at('workspace/.cache/vork-trial/only.bin')).size,limit-1)
})

test('运行副本按桶和完整主日志文件名归属，子代理只计入父会话，孤立目录和 blobs 不分摊', t=>{
  const {root,write} = fixture(t)
  const id = '01234567-0123-4567-abcd-0123456789ab', other = 'aaaaaaaa-1111-2222-3333-444444444444'
  const sessions = 'data/runtime/sessions', stem = `2026-01-01T01-02-03-000Z_${id}`
  const base = `${sessions}/bucket/${stem}`
  write(base+'.jsonl','123')
  write(`${base}/agent_${other}.jsonl`,'45')
  write(`${base}/deep/extra.bin`,'6789')
  write(`${sessions}/elsewhere/${stem}/orphan.txt`)
  write(`${sessions}/bucket/another_${id}/orphan.txt`)
  write(`${sessions}/bucket/no-uuid.jsonl`)
  write(`${sessions}/bucket/${other.toUpperCase()}.jsonl`,'12')
  write(`data/runtime/blobs/${id}`)
  const {runtime,groups} = scanFiles(root)
  assert.deepEqual(runtime,[{id,bytes:9,files:3},{id:other,bytes:2,files:1}])
  assert.equal(groups.find(row=>row.id === 'runtime').bytes,15)
})

test('桌面与内嵌浏览器只汇总缓存，运行期间不允许清理', t=>{
  const {root,write} = fixture(t)
  const desktop = 'data/desktop'
  for (const file of ['GPUCache/data','Code Cache/js/a','Partitions/forge-web/Cache/Cache_Data/index',
    'Partitions/forge-web/Network/Cookies','Local Storage/leveldb/drafts','Service Worker/CacheStorage/site']) {
    write(`${desktop}/${file}`)
  }
  const {caches} = scanFiles(root)
  assert.equal(caches.length,1)
  assert.equal(caches[0].files,3)
  assert.match(caches[0].blocked,/正在运行/)
  assert.throws(()=>cleanFiles(root,[selection(caches[0])]))
})

test('只移除选中的普通缓存文件，保留目录、资料、工作副本及相似路径', t=>{
  const {root,at,write} = fixture(t)
  const directories = [dx,npm,browser+'/Cache',browser+'/Code Cache',browser+'/GPUCache',
    browser+'/DawnWebGPUCache',profile+'/GPUPersistentCache']
  const files = directories.map(rel=>write(rel+'/nested/entry','123'))
  const selected = [dx,npm,profile]
  const protectedFiles = [gl+'/unselected',`${local}/npm-cache/_logs/a`,`${local}/NVIDIA/other/a`,
    'workspace/.cache/result','data/runtime/blobs/original','home/.omp/agent/resources/file',
    'backups/only/'+dx+'/copy', 'workspace/'+gl+'/copy',browser+'/Network/Cookies',browser+'/History',
    browser+'/Local Storage/drafts',browser+'/Service Worker/CacheStorage/app',browser+'/Cache-old/data',
    browser.replace('0123456789abcdef','0123456789abcdeg')+'/Cache/index',profile+'/Cache/index',
  ].map(rel=>write(rel))
  const {caches} = scanFiles(root)
  assert.equal(caches.length,selected.length+1)
  const items = selected.map(rel=>selection(caches.find(row=>row.path === at(rel))))
  assert.equal(caches.find(row=>row.path === at(profile)).files,5)
  assert.deepEqual(cleanFiles(root,items),{removedFiles:7,removedBytes:21,skipped:0})
  for (const file of files) {
    assert.equal(fs.existsSync(file),false)
    assert.ok(fs.statSync(path.dirname(file)).isDirectory())
  }
  for (const file of protectedFiles) assert.equal(fs.readFileSync(file,'utf8'),'x')
  assert.deepEqual(scanFiles(root).caches.map(c=>c.path),[at(gl)])
  assert.throws(()=>cleanFiles(root,items),/重新扫描/)
})

test('旧 Chrome 和 WebView2 缓存合并展示且禁止清理，不计入登录数据或工作区同名目录', t=>{
  const {root,write,at} = fixture(t)
  const chrome = local+'/Google/Chrome/User Data'
  const office = local+'/OfficePLUS/webview2/OPExcelAddin/EBWebView'
  const files = [chrome+'/Default/Cache/data',office+'/Default/Code Cache/javascript',office+'/GrShaderCache/index',
    local+'/ExampleApp/WebView2/EBWebView/Default/GPUCache/index',local+'/another/EBWebView/Default/Cache/data',
    chrome+'/Default/Network/Cookies',office+'/Default/Local Storage/data','workspace/EBWebView/Default/Cache/data',
  ].map(rel=>write(rel))
  const {caches} = scanFiles(root)
  assert.equal(caches.length,1)
  assert.equal(caches[0].bytes,5)
  assert.equal(caches[0].path,at(local))
  assert.match(caches[0].blocked,/其他应用/)
  assert.throws(()=>cleanFiles(root,[selection(caches[0])]))
  for (const file of files) assert.ok(fs.existsSync(file))
})

test('浏览器锁即使已过期也保护整个资料下的缓存，拒绝沿用上次扫描的选择', t=>{
  const {root,write,cache} = fixture(t)
  const web = write(browser+'/Cache/data'), gpu = write(profile+'/GPUPersistentCache/index')
  const original = selection(cache(profile))
  for (const name of ['lockfile','SingletonLock']) {
    const marker = write(`${profile}/${name}`,'owner')
    const row = cache(profile)
    assert.equal(row.blocked,'检测到浏览器锁标记，仅供查看')
    assert.equal(row.files,2)
    assert.throws(()=>cleanFiles(root,[original]),/保护/)
    assert.throws(()=>cleanFiles(root,[selection(row)]),/保护/)
    assert.equal(fs.readFileSync(marker,'utf8'),'owner')
    assert.ok(fs.existsSync(web) && fs.existsSync(gpu))
    fs.unlinkSync(marker)
  }
})

test('近期写入的缓存及同一活动浏览器资料下的缓存可见但不可清理', t=>{
  const {root,write} = fixture(t)
  const files = [write(dx+'/new','x',new Date()),write(browser+'/GPUCache/old'),write(browser+'/History','x',new Date())]
  const {caches} = scanFiles(root)
  assert.equal(caches.length,2)
  for (const row of caches) {
    assert.match(row.blocked,/占用/)
    assert.throws(()=>cleanFiles(root,[selection(row)]),/保护/)
  }
  for (const file of files) assert.ok(fs.existsSync(file))
})

test('越界、冒用其他缓存或根目录令牌、重复项和路径参数在任何删除前被拒绝', t=>{
  const {root,write,cache} = fixture(t)
  const other = fixture(t)
  const files = [write(dx+'/a'),write(gl+'/a'),other.write(dx+'/a')]
  const item = selection(cache(dx))
  for (const invalid of [item,{...item,id:'../../workspace'},{...item,id:'browser-../../workspace-http'},
    {...item,id:'workspace'},{...item,id:cache(gl).id},{...item,path:root},{id:cache(gl).id,token:'invalid'}]) {
    assert.throws(()=>cleanFiles(root,[item,invalid]))
  }
  assert.throws(()=>cleanFiles(other.root,[item]),/重新扫描/)
  for (const file of files) assert.ok(fs.existsSync(file))
})

test('确认后新增文件或同大小同时间替换文件使整批失效', t=>{
  const {root,at,write} = fixture(t)
  const first = write(dx+'/a'), second = write(gl+'/b')
  let items = scanFiles(root).caches.map(selection)
  const added = write(gl+'/c')
  assert.throws(()=>cleanFiles(root,items),/重新扫描/)
  assert.ok(fs.existsSync(added))
  items = scanFiles(root).caches.map(selection)
  fs.renameSync(second,at('kept'))
  write(gl+'/b','y')
  assert.throws(()=>cleanFiles(root,items),/重新扫描/)
  assert.equal(fs.readFileSync(first,'utf8'),'x')
  assert.equal(fs.readFileSync(second,'utf8'),'y')
})

test('缓存根联接、目录内联接和硬链接均受保护，不统计外部内容', t=>{
  const {root,at,write} = fixture(t)
  const external = write('../outside/secret','secret')
  const ordinary = write(dx+'/regular')
  fs.symlinkSync(path.dirname(external),at(dx+'/junction'),'junction')
  fs.symlinkSync(path.dirname(external),at(gl),'junction')
  fs.mkdirSync(at(npm),{recursive:true})
  fs.linkSync(external,at(npm+'/alias'))
  const report = scanFiles(root)
  assert.equal(report.skipped,3)
  assert.equal(report.totalBytes,1)
  assert.equal(report.caches.length,3)
  for (const row of report.caches) {
    assert.match(row.blocked,/链接/)
    assert.throws(()=>cleanFiles(root,[selection(row)]),/保护/)
  }
  assert.ok(fs.existsSync(ordinary))
  assert.equal(fs.readFileSync(external,'utf8'),'secret')
})

test('扫描后将祖先换成联接时拒绝访问，即使目标文件身份不变', t=>{
  const {root,at,write,cache} = fixture(t)
  write(gl+'/a')
  const item = selection(cache(gl))
  fs.renameSync(at('home'),at('../moved'))
  fs.symlinkSync(at('../moved'),at('home'),'junction')
  assert.throws(()=>cleanFiles(root,[item]),/重新扫描/)
  assert.equal(scanFiles(root).skipped,1)
  assert.equal(fs.readFileSync(at('../moved/AppData/Local/NVIDIA/GLCache/a'),'utf8'),'x')
})
