'use strict'
// Isolated synthetic workload on the project volume. No access to real journals.
// node tools/session-lab/fixtures/many-files.cjs [backend ...]
const fs=require('node:fs'),path=require('node:path'),assert=require('node:assert/strict')
const {randomUUID,createHash}=require('node:crypto')
const project=path.resolve(__dirname,'../../..')
const scratch=path.join(project,'.forge-runtime-source')
fs.mkdirSync(scratch,{recursive:true})
const root=fs.mkdtempSync(path.join(scratch,'fixture-'))
const opts={dataDir:path.join(root,'data'),legacyDir:path.join(root,'legacy','sessions'),sessionDir:path.join(root,'data','runtime','sessions')}
Object.assign(process.env,{HOME:root,USERPROFILE:root,FORGE_PRIVATE_ROOT:root,FORGE_DATA:opts.dataDir,PI_CODING_AGENT_DIR:path.join(root,'legacy'),FORGE_SQL_PRIMARY:'1'})
const id=randomUUID(),original=path.join(opts.legacyDir,'bucket',id+'.jsonl'),stem=original.slice(0,-6)
const line=o=>JSON.stringify(o)+'\n'
function journal(file,task,rows,len) {
 const fd=fs.openSync(file,'wx')
 fs.writeFileSync(fd,line({type:'session',version:3,id:task?randomUUID():id,cwd:root,...(task&&{forkTrigger:'task'})}))
 for(let i=0;i<rows;i++)fs.writeFileSync(fd,line({type:'message',id:'e'+i,parentId:i?'e'+(i-1):null,message:{role:i%4===0?'user':'toolResult',content:i%4===0?'sample '+i:randomUUID()+'payload '.repeat(len)}}))
 fs.closeSync(fd)
}
async function run(){
 fs.mkdirSync(stem,{recursive:true});journal(original,false,8192,2485)
 for(let i=0;i<135;i++)journal(path.join(stem,'task'+i+'.jsonl'),true,64,1780)
 for(let i=0;i<1539;i++){
   const dir=path.join(stem,'task'+i%135);fs.mkdirSync(dir,{recursive:true});fs.writeFileSync(path.join(dir,i+'.log'),randomUUID()+'payload '.repeat(1650))
 }
 const hash=file=>createHash('sha256').update(fs.readFileSync(file)).digest('hex')
 const digest=hash(original)
 const timed=async(label,fn)=>{const start=performance.now(),r=await fn();console.log(label,Math.round(performance.now()-start));return r}
 for(const backend of process.argv.length>2 ? process.argv.slice(2) : ['backend']) {
   console.log(backend)
   const start=require(path.resolve(project,backend,'conversation-sync.cjs'))
   let s
   async function open(){s=start(opts);await s.ready;assert.equal(s.status().mode,'sqlite',s.status().error)}
   try {
     if(!fs.existsSync(path.join(opts.dataDir,'conversation-primary.json'))){await timed('initial import + verify',open);console.log('stats',s.status().rawBytes,s.status().journals);await s.close()}
     await timed('restart',open);s.pin(id)
     const file=await timed('checkout',()=>s.checkout(id));assert.equal(hash(file),digest)
     const check=async()=>{await s.checkpoint(true);assert.equal(s.status().error,'')}
     await timed('first checkpoint',check);await timed('warm checkout',()=>s.checkout(id));await timed('unchanged checkpoint',check)
     await timed('append+flush',()=>fs.appendFileSync(file,line({type:'message',id:randomUUID(),parentId:'e8191',message:{role:'user',content:'hello'}}),{flush:true}))
     await timed('append checkpoint',check)
     s.unpin(id);await timed('retire',()=>s.sweepIdle());assert(!fs.existsSync(file),s.status().error)
     s.pin(id);const again=await timed('reopen',()=>s.checkout(id));assert(fs.statSync(again).size>fs.statSync(original).size);await timed('repeat first checkpoint',check);s.unpin(id)
   } finally {await s?.close()}
   assert.equal(hash(original),digest)
   fs.rmSync(opts.dataDir,{recursive:true,force:true,maxRetries:5})
 }
}
run().finally(()=>fs.rmSync(root,{recursive:true,force:true,maxRetries:5}))
