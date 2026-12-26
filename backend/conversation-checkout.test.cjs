'use strict'
const test=require('node:test'),assert=require('node:assert/strict')
const fs=require('node:fs'),os=require('node:os'),path=require('node:path')
const {randomUUID}=require('node:crypto')
const {NativeIndex}=require('./conversation-index.cjs')
const {checkout,location}=require('./conversation-primary.cjs')
const {stamp,hash}=require('./conversation-bundle.cjs')

async function fixture(t,padding=0,extras=0) {
  const dataDir=fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()),'forge-checkout-'))
  const sessionDir=path.join(dataDir,'runtime','sessions'),file=path.join(dataDir,'conversations.sqlite')
  const options={dataDir,sessionDir,file,primary:true},id=randomUUID(),db=new NativeIndex(file)
  t.after(()=>{db.close();fs.rmSync(dataDir,{recursive:true,force:true,maxRetries:5})})
  const main=path.join(sessionDir,'bucket',id+'.jsonl'),side=path.join(main.slice(0,-6),'local','clip.bin')
  fs.mkdirSync(path.dirname(side),{recursive:true})
  fs.writeFileSync(main,JSON.stringify({type:'session',version:3,id,cwd:dataDir})+'\n'+
    JSON.stringify({type:'message',id:'m',parentId:null,message:{role:'user',content:'原始消息'}})+' '.repeat(padding)+'\n')
  fs.writeFileSync(side,Buffer.alloc(padding?131072:8192,1))
  for(let i=0;i<extras;i++)fs.writeFileSync(path.join(main.slice(0,-6),i+'.txt'),Buffer.alloc(1024,i))
  assert.deepEqual((await db.sync(options,true)).errors,[])
  fs.unlinkSync(main)
  if(extras||padding)fs.rmSync(main.slice(0,-6),{recursive:true})
  else fs.unlinkSync(side)
  return {db,options,id,main,side}
}

test('多块主日志恢复后首次同步复用已验证文件，时间戳与实际发布结果一致',async t=>{
  const {db,options,id,main}=await fixture(t,16*1024*1024)
  const sql=db._sql,source=db.sources()[0]
  const last=sql.get`SELECT hash FROM parts WHERE file=(SELECT id FROM files WHERE sid=${id}) ORDER BY pos DESC LIMIT 1`
  sql.run`UPDATE blocks SET bytes=bytes+1 WHERE hash=${last.hash}`
  await assert.rejects(checkout(db,options,id),/数据块校验失败/)
  assert(!fs.existsSync(main))
  assert.equal(db.sources()[0].stamp,source.stamp)
  assert.deepEqual(fs.readdirSync(path.join(options.dataDir,'runtime')).filter(n=>n.startsWith('checkout-')||n.endsWith('.partial')),[])
  sql.run`UPDATE blocks SET bytes=bytes-1 WHERE hash=${last.hash}`
  assert.equal(await checkout(db,options,id),main)
  const current=db.sources()[0],record=JSON.parse(current.row_json),stat=fs.lstatSync(main)
  assert.equal(current.stamp,stamp(stat))
  assert.equal(record.changed,stat.ctimeMs)
  assert.equal(record.row.updated,stat.mtimeMs)
  const paths=new Set()
  for(const row of sql.all`SELECT name,digest,stamp FROM files JOIN file_state ON file=files.id WHERE chat=${id}`) {
    const dest=location(options,main,row.name)
    paths.add(dest)
    assert.equal(hash(fs.readFileSync(dest)),row.digest)
    assert.equal(stamp(fs.lstatSync(dest)),row.stamp)
  }
  const read=fs.readFileSync
  t.mock.method(fs,'readFileSync',(file,...args)=>{
    assert(!paths.has(file),'未更改的工作文件不应重新读取')
    return read(file,...args)
  })
  assert.deepEqual((await db.sync(options,true)).errors,[])
})

test('批量发布不能替换并发出现的空目录，冲突清理后可完整重试',{
  skip:process.platform!=='win32'||os.availableParallelism()<2
},async t=>{
  const {db,options,id,main,side}=await fixture(t,0,127)
  const dir=main.slice(0,-6),source=db.sources()[0],rename=fs.renameSync
  let conflict=true
  t.mock.method(fs,'renameSync',(from,to)=>{
    if(to===dir) {
      assert(!fs.existsSync(main))
      if(conflict)fs.mkdirSync(dir)
    }
    return rename(from,to)
  })
  await assert.rejects(checkout(db,options,id),error=>error.dest===dir)
  assert(!fs.existsSync(main))
  assert.deepEqual(fs.readdirSync(dir),[])
  assert.equal(db.sources()[0].stamp,source.stamp)
  assert.deepEqual(fs.readdirSync(path.join(options.dataDir,'runtime')),['sessions'])
  fs.rmdirSync(dir)
  conflict=false
  assert.equal(await checkout(db,options,id),main)
  assert.deepEqual(fs.readFileSync(side),Buffer.alloc(8192,1))
  for(const row of db._sql.all`SELECT name,digest,stamp FROM files JOIN file_state ON file=files.id WHERE chat=${id}`) {
    const dest=location(options,main,row.name)
    assert.equal(hash(fs.readFileSync(dest)),row.digest)
    assert.equal(stamp(fs.lstatSync(dest)),row.stamp)
  }
})

test('主日志发布时修改已经校验的附件，首次同步仍能捕获修改',async t=>{
  const {db,options,id,main,side}=await fixture(t)
  const link=fs.promises.link
  t.mock.method(fs.promises,'link',(from,to)=>{
    if(to===main)fs.appendFileSync(side,'追加内容')
    return link(from,to)
  })
  assert.equal(await checkout(db,options,id),main)
  const latest=hash(fs.readFileSync(side))
  const saved=()=>db._sql.get`SELECT digest FROM files WHERE chat=${id} AND sid IS NULL`.digest
  assert.notEqual(saved(),latest)
  assert.deepEqual((await db.sync(options,true)).errors,[])
  assert.equal(saved(),latest)
})

test('主日志链接完成时被追加，保留写入且不把新内容标记成已同步',async t=>{
  const {db,options,id,main}=await fixture(t)
  const source=db.sources()[0],link=fs.promises.link
  t.mock.method(fs.promises,'link',async (from,to)=>{
    await link(from,to)
    if(to===main)fs.appendFileSync(main,JSON.stringify({type:'message',id:'n',parentId:'m',message:{role:'user',content:'并发写入'}})+'\n')
  })
  await assert.rejects(checkout(db,options,id),/工作文件已变化/)
  assert.equal(db.sources()[0].stamp,source.stamp)
  assert.equal(fs.lstatSync(main).nlink,1)
  assert.deepEqual((await db.sync(options,true)).errors,[])
  assert.match(db.rawEvent(id,'n').toString(),/并发写入/)
})
