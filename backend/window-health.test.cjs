'use strict'
const test = require('node:test')
const assert = require('node:assert/strict')
const {EventEmitter} = require('node:events')
const {createWindowHealth} = require('./window-health.cjs')

// Real pixel and crash cases live in window-health-smoke. Use a virtual clock
// for delayed replies and the five-minute rolling recovery limit.
function fixture(t) {
  t.mock.timers.enable({apis:['Date','setTimeout'],now:100000})
  const events = [], actions = []
  const host = {status:'empty', visible:true, blocked:false, prepare:async()=>{}}
  function create(budget) {
    const wc = new EventEmitter(), win = new EventEmitter()
    Object.assign(win, {webContents:wc, isDestroyed:()=>false, isVisible:()=>host.visible, isMinimized:()=>false})
    Object.assign(wc, {mainFrame:{}, ipc:new EventEmitter(), isCrashed:()=>false, isLoadingMainFrame:()=>false,
      getOSProcessId:()=>123, invalidate:()=>actions.push('redraw'), send:(_channel,ticket)=>{
        const reply=()=>wc.ipc.emit('forge-window-pulse',{senderFrame:wc.mainFrame},ticket,host.status)
        if(host.delay)host.late=reply
        else reply()
      }})
    const health=createWindowHealth({win,budget,log:(_,event)=>events.push(event),blocked:()=>host.blocked,
      prepare:()=>host.prepare(),reload:()=>{actions.push('reload');health.ready('example.js')},
      rebuild:next=>{actions.push('rebuild');win.emit('closed');create(next)},
      timing:{interval:10,timeout:10,settle:10,confirm:10,stable:100}})
    health.ready('example.js')
    host.win=win
  }
  create()
  async function ticks(n){
    for(let i=0;i<n;i++){
      t.mock.timers.tick(10)
      await new Promise(resolve=>setImmediate(resolve))
    }
  }
  return {host,events,actions,ticks}
}

test('a persistent root failure cannot bypass the rolling limit by replacing the window',async t=>{
  const {actions,events,ticks}=fixture(t)
  await ticks(24)
  assert.deepEqual(actions,['redraw','reload','redraw','rebuild','redraw'])
  assert.equal(events.filter(row=>row.action==='limited').length,1)
  t.mock.timers.tick(300001)
  await ticks(1)
  assert.equal(actions.filter(a=>a==='reload').length,2)
})

test('failed draft writes defer navigation and a later successful flush can recover',async t=>{
  const {host,actions,events,ticks}=fixture(t)
  host.prepare=async()=>{throw Error('secret draft')}
  await ticks(5)
  assert.deepEqual(actions,['redraw'])
  assert(events.some(row=>row.action==='deferred'))
  assert(!JSON.stringify(events).includes('secret draft'))
  host.prepare=async()=>{}
  await ticks(1)
  assert.deepEqual(actions,['redraw','reload'])
})

test('blocking desktop actions and hidden windows cancel recovery, including an in-flight flush',async t=>{
  const {host,actions,ticks}=fixture(t)
  host.blocked=true
  await ticks(6)
  host.blocked=false
  host.visible=false
  await ticks(6)
  assert.deepEqual(actions,[])
  host.visible=true
  const pending=Promise.withResolvers()
  host.prepare=()=>pending.promise
  await ticks(3)
  host.win.emit('minimize')
  pending.resolve()
  await ticks(1)
  assert.deepEqual(actions,['redraw'])
})

test('late renderer replies cannot resurrect a cancelled probe',async t=>{
  const {host,actions,ticks}=fixture(t)
  host.delay=true
  await ticks(1)
  host.win.emit('hide')
  host.late()
  host.delay=false
  await ticks(1)
  assert.deepEqual(actions,[])
})
