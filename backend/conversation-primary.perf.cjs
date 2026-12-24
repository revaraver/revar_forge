'use strict'
// Run with node backend/conversation-primary.perf.cjs. Measure storage only,
// without engine startup. Native JSONL is already in place and has no SQL sync.
const fs=require('node:fs'),os=require('node:os'),path=require('node:path')
const assert=require('node:assert/strict')
const {randomUUID}=require('node:crypto')
const {hash}=require('./conversation-bundle.cjs')
const {inspectJournal}=require('./conversation-journal.cjs')
const start=require('./conversation-sync.cjs')
const line=row=>JSON.stringify(row)+'\n'
const message=(i,parentId,role,content)=>line({type:'message',id:'m'+i,parentId,message:{role,content}})
function generate(file,id) {
  const fd=fs.openSync(file,'wx'), noise=Buffer.alloc(6144)
  let seed=42
  try {
    fs.writeFileSync(fd,line({type:'session',version:3,id,cwd:path.dirname(file)}))
    for(let i=0;i<8192;i++) {
      const role=['user','assistant','toolResult','toolResult'][i%4]
      for(let j=0;j<noise.length;j+=4)noise.writeUInt32LE(seed=(Math.imul(seed,1664525)+1013904223)>>>0,j)
      const text=role==='toolResult'?noise.toString('base64')+' build finished\n'.repeat(980):`第${i}条 `+'测试内容 '.repeat(80)
      fs.writeFileSync(fd,message(i,i?'m'+(i-1):null,role,text))
    }
    fs.fsyncSync(fd)
  } finally {fs.closeSync(fd)}
}
async function run(root) {
  const dataDir=path.join(root,'data'),sessionDir=path.join(dataDir,'runtime','sessions'),legacyDir=path.join(root,'legacy','sessions')
  const id=randomUUID(),original=path.join(legacyDir,'bucket',id+'.jsonl'),native=path.join(root,'native.jsonl')
  fs.mkdirSync(path.dirname(original),{recursive:true})
  generate(original,id)
  const digest=hash(fs.readFileSync(original))
  fs.copyFileSync(original,native)
  const service=start({dataDir,sessionDir,legacyDir}),times={}
  let round=0
  async function timed(name,fn) {
    const before=performance.now(),result=await fn(),ms=performance.now()-before
    if(round)(times[name]??=[]).push(ms)
    return result
  }
  try {
    await service.ready
    assert.equal(service.status().mode,'sqlite',service.status().error)
    console.log({node:process.version,bytes:fs.statSync(original).size,compressed:service.status().compressedBytes})
    service.pin(id)
    for(;round<=5;round++)for(const append of [false,true]) {
      const suffix=append?'Append':'Unchanged'
      const delta=append?message(8192+round,'m8190','user','新增分支 '+round):''
      await timed('nativeOpen',()=>{
        const fd=fs.openSync(native,'r')
        try {fs.fstatSync(fd)} finally {fs.closeSync(fd)}
      })
      const work=await timed('sqlCheckout',()=>service.checkout(id))
      if(!append)await timed('nativeReadInspect',()=>inspectJournal(fs.readFileSync(native)).events.length)
      if(append)for(const [name,file] of [['native',native],['sql',work]])
        await timed(name+'AppendFlush',()=>fs.appendFileSync(file,delta,{flush:true}))
      await timed('sqlCheckpoint'+suffix,()=>service.checkpoint(true))
      assert.equal(service.status().error,'')
      assert.equal(service.status().events,8192+round+Number(append))
      assert.equal(hash(fs.readFileSync(work)),hash(fs.readFileSync(native)))
      service.unpin(id);await service.sweepIdle();assert(!fs.existsSync(work),service.status().error);service.pin(id)
    }
    assert.equal(hash(fs.readFileSync(original)),digest)
    for(const [name,values] of Object.entries(times)) {
      const sorted=values.toSorted((a,b)=>a-b),i=Math.floor(sorted.length/2)
      console.log(name,'median ms',((sorted[i]+sorted.at(-i-1))/2).toFixed(3),'samples',values.map(v=>v.toFixed(3)).join(' '))
    }
  } finally {await service.close()}
}
const root=fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()),'forge-primary-perf-'))
run(root).finally(()=>fs.rmSync(root,{recursive:true,force:true,maxRetries:5}))
