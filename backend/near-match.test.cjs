'use strict'
const test=require('node:test')
const assert=require('node:assert/strict')
const {nearMatcher}=require('./near-match.mjs')

test('局部编辑距离允许替换、插入和省略，返回原文范围，不把词序相反当命中',()=>{
  const game=nearMatcher('云上小镇春日冒险记')
  assert.deepEqual(game.find('并行云上小镇夏夜冒险记 #20 fork'),{matchedText:'云上小镇夏夜冒险记',distance:2,start:2})
  assert.equal(game.find('山下小镇漫长的冒险之旅'),null)
  const name=nearMatcher('CloudMap')
  for (const variant of ['Cloud-Map','CludMap','cloudMAP','CloXdMap']) {
    const match=name.find(`sample/${variant}/tools`)
    assert.deepEqual(match,{matchedText:variant,distance:variant==='cloudMAP'?0:1,start:7})
  }
  assert.equal(name.find('MAPcloud'),null)
  assert.equal(name.find('CloudMxp and CloudMap').distance,0)
  assert.equal(nearMatcher('工单报表').find('新建工单图表后').distance,1)
})

test('Unicode 原始坐标可用于跳转，长文本仅对局部窗口比对',()=>{
  const prefix='İ𠀀开场\n'+'旧记录'.repeat(40000)
  assert.deepEqual(nearMatcher('青山𠀁动画').find(prefix+'青山𠀀动画开始'),{matchedText:'青山𠀀动画',distance:1,start:prefix.length})
  assert.equal(nearMatcher('abcdefgh').find('abc'+' '.repeat(300)+'abcdxfgh').matchedText,'abcdxfgh')
  assert.equal(nearMatcher('abcdefghijkl').find('abc xyz'),null)
  for(const term of ['不够长','()/[]','x'.repeat(49),'a\0bc'])assert.equal(nearMatcher(term),null)
  assert.equal(nearMatcher('x'.repeat(48)).find('x'.repeat(47)).distance,1)
})
