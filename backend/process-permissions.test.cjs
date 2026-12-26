'use strict'
const test=require('node:test')
const assert=require('node:assert/strict')
const path=require('node:path')
const permissions=require('./process-permissions.cjs')

test('Windows token probe reports unknown when unavailable and retries for the actual process', {skip:process.platform!=='win32'},async()=>{
  const root=process.env.SystemRoot
  try{
    process.env.SystemRoot=path.join(__filename,'unavailable')
    assert.deepEqual(await permissions(),{pid:process.pid,elevated:null})
  }finally{process.env.SystemRoot=root}
  const current=await permissions()
  assert.equal(current.pid,process.pid)
  assert.equal(typeof current.elevated,'boolean')
})

test('non-Windows hosts cannot certify Windows elevation',{skip:process.platform==='win32'},async()=>{
  assert.deepEqual(await permissions(),{pid:process.pid,elevated:null})
})
