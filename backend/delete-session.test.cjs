'use strict'
const test=require('node:test'),assert=require('node:assert/strict')
const fs=require('node:fs'),path=require('node:path'),os=require('node:os')
const {randomUUID}=require('node:crypto')
const create=require('./delete-session.cjs')
const cwd=process.cwd(),id=randomUUID(),session={id,cwd,source:'omp',fresh:true}
const worker={id,sid:id,pid:100,turn:7,busy:false}
function scenario(options={}){
  const events=[],calls=[]
  const state={workers:[],native:[],terminals:[],...options.state}
  const history={deletionTarget:async()=>null,verifyLease:async()=>{},...options.history}
  const handler=create({history,hasPanel:()=>!!options.panel,send:e=>events.push(e.type),
    async call(method,p){
      calls.push(method)
      if(method==='shutdownStatus')return state
      if(method==='rpc'){
        assert.deepEqual(p.expected,{id,sid:id,pid:100,turn:7})
        if(p.cmd.type==='get_state')return options.rpc||{}
        if(p.cmd.type==='get_subagents')return options.agents||[]
      }
      if(method==='nativeJobs')return options.jobs||[]
      if(method==='fuseState')return {groups:options.groups||[]}
      if(method==='release'){
        assert.equal(p.interrupt,false);assert.deepEqual(p.expected,{id,sid:id,pid:100,turn:7})
        if(options.releaseError)throw Error('still busy')
        state.workers=[];return
      }
      assert.fail(method)
    }})
  return {events,calls,handler}
}
const live={...session,pid:worker.pid},state={workers:[worker]}

test('仅可删除标识明确且来自 OMP 的对话',async()=>{
  const f=scenario()
  for(const p of [{source:'agy'},{sid:'another'},{id:'../bad'},{cwd:'bad'},{file:'relative.jsonl'}])await assert.rejects(f.handler.remove({...session,...p}),/变化/)
  assert.deepEqual(f.calls,[])
})
test('原生模式、终端、独立窗口、活动任务、排队消息和进程变化均不能触发释放',async()=>{
  for(const options of [{state:{native:[{id}]}},{state:{terminals:[{id}]}},{panel:true},{state:{workers:[{...worker,busy:true}]}},
    {state:{workers:[{...worker,pid:101}]}},{rpc:{isSettled:false}},{rpc:{hasPendingAsyncWork:true}},{rpc:{queuedMessages:{followUp:['next']}}},
    {agents:[{status:'pending'}]},{jobs:[{status:'running'}]},{groups:[{status:'recovering'}]}]){
    const f=scenario({state,...options})
    await assert.rejects(f.handler.remove(live),/先关闭|先退出|仍有|已变化/)
    assert(!f.calls.includes('release'));assert.deepEqual(f.events,[])
  }
})
test('只正常释放空闲进程，关闭竞争、外部占用或无法验证租约时不删除',async()=>{
  const f=scenario({state,releaseError:true})
  await assert.rejects(f.handler.remove(live),/busy/)
  assert.deepEqual(f.events,['workerDraining','workerDrainCancelled'])
  const held=scenario({history:{verifyLease:async()=>{throw Error('held')}}})
  await assert.rejects(held.handler.remove(session),/held/);assert.deepEqual(held.events,[])
  const ok=scenario({state})
  assert.deepEqual(await ok.handler.remove(live),{fileDeleted:false});assert.deepEqual(ok.events,['workerDraining','workerDetached','sessionDeleted'])
})
test('拒绝重复提交，租约检查期间文件变化时取消',async t=>{
  const dir=fs.mkdtempSync(path.join(os.tmpdir(),'forge-delete-race-'))
  t.after(()=>fs.rmSync(dir,{recursive:true,force:true}))
  const file=path.join(dir,'sample.jsonl');fs.writeFileSync(file,'test')
  const target={file,stat:fs.statSync(file)},gate=Promise.withResolvers()
  const f=scenario({history:{deletionTarget:async()=>target,verifyLease:()=>gate.promise}})
  const run=f.handler.remove(session)
  await assert.rejects(f.handler.remove(session),/正在删除/)
  fs.appendFileSync(file,' new');gate.resolve();await assert.rejects(run,/变化/)
  assert(!f.handler.busy);assert.deepEqual(f.events,[])
  assert.equal(fs.readFileSync(file,'utf8'),'test new')
})
test('会话目录中按记录头定位，拒绝错误路径、同 ID 副本和续接链，保留独立分支',async t=>{
  const base=fs.mkdtempSync(path.join(os.tmpdir(),'forge-delete-files-'))
  const old={HOME:process.env.HOME,USERPROFILE:process.env.USERPROFILE}
  t.after(()=>{for(const [k,v] of Object.entries(old))if(v==null)delete process.env[k];else process.env[k]=v;fs.rmSync(base,{recursive:true,force:true})})
  process.env.HOME=process.env.USERPROFILE=base
  assert.equal(os.homedir(),base)
  const history=require('./history.cjs')({}),bucket=path.join(base,'.omp','agent','sessions','project')
  fs.mkdirSync(bucket,{recursive:true})
  function save(name,extra={}){
    const file=path.join(bucket,name+'.jsonl')
    fs.writeFileSync(file,JSON.stringify({type:'session',id,cwd,...extra})+'\n');return file
  }
  const file=save('target'),fork=save('fork',{id:randomUUID(),branchOf:id})
  const request={...session,file,fresh:false}
  await assert.rejects(history.deletionTarget({...request,file:fork}),/位置/)
  const copy=save('copy');await assert.rejects(history.deletionTarget(request),/多份/);fs.unlinkSync(copy)
  const chain=save('continuation',{id:randomUUID(),continuationOf:id});await assert.rejects(history.deletionTarget(request),/多份/);fs.unlinkSync(chain)
  const target=await history.deletionTarget(request);assert.equal(target.file,file)
  const f=scenario({history:{deletionTarget:history.deletionTarget}})
  const denied=t.mock.method(fs.promises,'unlink',async()=>{throw Error('denied')})
  await assert.rejects(f.handler.remove(request),/无法删除对话记录/);assert(fs.existsSync(file));assert.deepEqual(f.events,[])
  assert.deepEqual(denied.mock.calls.map(c=>c.arguments),[[file]])
  denied.mock.restore()
  assert.deepEqual(await f.handler.remove(request),{fileDeleted:true});assert(fs.existsSync(fork));assert(!fs.existsSync(file))
  assert.deepEqual(f.events,['sessionDeleted'])
})
