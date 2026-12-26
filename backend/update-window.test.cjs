'use strict'
const test=require('node:test')
const assert=require('node:assert/strict')
const {EventEmitter}=require('node:events')
const {setImmediate:nextTurn}=require('node:timers/promises')
const updateWindow=require('./update-window.cjs')

function fixture(ignored){
  const w=new EventEmitter()
  let visible=false,minimized=false,destroyed=false
  const events=[]
  w.isVisible=()=>visible
  w.isMinimized=()=>minimized
  w.isDestroyed=()=>destroyed
  w.show=()=>{
    events.push('show')
    if(ignored>0){ignored--;return}
    visible=true
    w.emit('show')
  }
  w.minimize=()=>{minimized=true;w.emit('minimize')}
  w.restore=()=>{minimized=false;w.emit('restore')}
  w.close=()=>{w.emit('close');destroyed=true;w.emit('closed')}
  const mount=updateWindow(w,()=>events.push('receipt'))
  return {w,events,mount,ready:()=>w.emit('ready-to-show')}
}

for(const ignored of [0,1])for(const mountFirst of [true,false]){
  test(`${ignored?'旧助手隐藏首次显示':'新版助手正常显示'}，${mountFirst?'首屏':'窗口'}先就绪，仅显示成功后确认一次`,async()=>{
    const {w,events,mount,ready}=fixture(ignored)
    const shows=ignored?['show','show']:['show']
    if(mountFirst){mount();assert.deepEqual(events,[])}
    ready()
    if(ignored)assert.deepEqual(events,['show'])
    await nextTurn()
    if(!mountFirst){assert.deepEqual(events,shows);mount()}
    assert.deepEqual(events,[...shows,'receipt'])
    w.minimize();mount();w.restore();w.emit('show')
    await nextTurn()
    assert.deepEqual(events,[...shows,'receipt'])
  })
}

test('首次显示被忽略后关闭窗口，不再自动打开或确认',async()=>{
  const {w,events,mount,ready}=fixture(1)
  ready();w.close();mount()
  await nextTurn()
  assert.deepEqual(events,['show'])
})

test('首屏挂载前用户最小化，等手动恢复后确认，避免抢焦点',async()=>{
  const {w,events,mount,ready}=fixture(0)
  ready();w.minimize();mount()
  await nextTurn()
  assert.deepEqual(events,['show'])
  w.restore()
  assert.deepEqual(events,['show','receipt'])
})

test('两次显示都失败不写回执，用户从托盘打开后才确认',async()=>{
  const {w,events,mount,ready}=fixture(2)
  ready();mount()
  await nextTurn();await nextTurn()
  assert.deepEqual(events,['show','show'])
  w.show()
  assert.deepEqual(events,['show','show','show','receipt'])
})
