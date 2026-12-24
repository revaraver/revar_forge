'use strict'

// The outbox is committed with the group in fuse-tasks.json. A later dispatch
// may replace the group ticket before the previous report reaches the root.
function createOutbox({data,owners,children,config,paused,record}) {
  const pending=data.outbox??=[]
  const requests=new Map(),timers=new Map(),delays=new Map()
  const snapshot=g=>({rootSid:g.rootSid,name:g.name,id:g.id,ticket:g.ticket,status:g.status,error:g.error,summary:g.summary})
  for(const g of data.groups)if(!g.silent&&g.ticket&&['queued','failed'].includes(g.delivery)&&!pending.some(p=>p.ticket===g.ticket))pending.push(snapshot(g))
  function enqueue(g){
    if(!g.silent&&g.ticket&&!pending.some(p=>p.ticket===g.ticket)){
      g.delivery='queued'
      pending.push(snapshot(g))
    }
    record(g)
    flush(g.rootSid)
  }
  function remove(items){
    for(const item of items){const i=pending.indexOf(item);if(i>=0)pending.splice(i,1)}
  }
  function detach(sid){
    requests.delete(sid)
    clearTimeout(timers.get(sid));timers.delete(sid);delays.delete(sid)
  }
  function discard(sid){
    detach(sid)
    const items=pending.filter(p=>p.rootSid===sid)
    if(!items.length)return
    remove(items)
    for(const g of children(sid))if(items.some(p=>p.ticket===g.ticket))g.delivery=undefined
    record(null,sid)
  }
  function retry(sid){
    if(timers.has(sid))return
    const delay=Math.min((delays.get(sid)||500)*2,30000)
    delays.set(sid,delay)
    timers.set(sid,setTimeout(()=>{timers.delete(sid);flush(sid)},delay).unref())
  }
  function flush(sid){
    const w=owners.get(sid)
    if(!w||w.closing||requests.has(sid)||timers.has(sid)||!pending.some(p=>p.rootSid===sid))return
    if(paused.has(sid)||!config(w).enabled)return
    const valid=()=>owners.get(sid)===w&&!w.closing&&w.sid===sid
    const request=Symbol()
    requests.set(sid,request)
    setImmediate(async()=>{
      const current=()=>requests.get(sid)===request&&valid()
      let items,accepted=false,failed=false
      try{
        if(!current()||paused.has(sid)||!config(w).enabled)return
        if(!w.jobs||w.compacting||w.rewinding||w.recovery?.busy||w.dialogs?.size){retry(sid);return}
        items=pending.filter(p=>p.rootSid===sid).slice(0,8)
        if(!items.length)return
        const reply=await w.jobs.report(items.map(({rootSid,...item})=>item))
        if(!current())return
        accepted=reply?.pending!==true
        if(accepted){remove(items);delays.delete(sid)}
      }catch(error){
        if(!current())return
        failed=true
        if(!delays.has(sid))w.emit?.({type:'notice',level:'warning',message:'Fuse 报告暂未确认，将自动重试。'+error.message})
      }finally{
        if(requests.get(sid)===request){
          requests.delete(sid)
          if(items?.length&&valid()){
            for(const g of children(sid))if(items.some(p=>p.ticket===g.ticket))g.delivery=accepted?'accepted':failed?'failed':'queued'
            record(null,sid)
            if(accepted)flush(sid);else retry(sid)
          }
        }
      }
    })
  }
  return {enqueue,flush,detach,discard}
}
module.exports={createOutbox}
