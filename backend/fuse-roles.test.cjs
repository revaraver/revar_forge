'use strict'
const test=require('node:test'), assert=require('node:assert/strict')
const roles=require('./fuse-roles.cjs')
const config={captain:{autonomy:'execute'},worker:{autonomy:'implement'},maxPerCaptain:2,roles:[{name:'审查',prompt:'检查证据'}]}
for (const [kind,apply,denied] of [['二级',roles.assignment,'manage'],['三级',roles.workerProfile,'own']]) {
  test(`${kind}临时角色允许省略或留空预设，仍校验名称及权限`,()=>{
    const dynamic={role:'校对',rolePrompt:'复核引用'}
    const expected=apply(config,dynamic)
    for(const preset of ['', ' \t '])assert.deepEqual(apply(config,{...dynamic,preset}),expected)
    assert.equal(apply(config,{...dynamic,preset:' 审查 '}).prompt,'检查证据\n复核引用')
    for(const preset of [null,0,false,{},[],['审查'],'未知'])assert.throws(()=>apply(config,{...dynamic,preset}),/角色预设/)
    assert.throws(()=>apply(config,{...dynamic,preset:'',autonomy:denied}),/超出本层授权/)
  })
}
