'use strict'
const test = require('node:test')
const assert = require('node:assert/strict')
const { turnMarkers, turnChildren } = require('../src/turnGroups.mjs')

function checkCover(groups, start, end) {
  let cursor = start
  for (const group of groups) {
    const size = group.end - group.start
    assert.equal(group.start, cursor)
    assert.ok(size > group.unit / 10 && size <= group.unit)
    assert.equal(group.start % group.unit, 0)
    assert.ok(Number.isInteger(Math.log10(group.unit)))
    cursor = group.end
  }
  assert.equal(cursor, end)
}

test('短对话逐轮显示，超过 24 轮只展开当前十轮', () => {
  for (const count of [0, 1, 2, 10, 23, 24]) {
    const markers = turnMarkers(count, count - 1)
    checkCover(markers, 0, count)
    assert.equal(markers.length, count)
  }
  const groups = turnMarkers(25, 10)
  assert.deepEqual(groups[0], { start: 0, end: 10, unit: 10 })
  assert.equal(groups.filter(g => g.unit === 1).length, 10)
  assert.deepEqual(groups.at(-1), { start: 20, end: 25, unit: 10 })
})

test('跨十进制边界连续覆盖，当前轮独立可选，标记数随位数增长', () => {
  for (let unit = 10; unit <= 1_000_000_000; unit *= 10) {
    for (const count of [unit - 1, unit, unit + 1, unit + 7, 2 * unit + 13, 9 * unit - 1]) {
      for (const active of [0, 1, Math.floor(count / 2), unit - 2, unit - 1, unit, count - 1]) {
        if (active >= count) continue
        const markers = turnMarkers(count, active)
        checkCover(markers, 0, count)
        assert.ok(markers.length <= Math.max(24, 9 * String(count - 1).length + 1))
        assert.ok(markers.some(g => g.start === active && g.unit === 1))
        for (const group of markers) {
          if (group.unit === 1) continue
          const children = turnChildren(group)
          assert.ok(children.length >= 2 && children.length <= 10)
          checkCover(children, group.start, group.end)
        }
      }
    }
  }
})

test('一亿零一轮保留亿级标记，从亿级组逐级定位到单轮', () => {
  const groups = turnMarkers(100_000_001, 100_000_000)
  assert.deepEqual(groups, [
    { start: 0, end: 100_000_000, unit: 100_000_000 },
    { start: 100_000_000, end: 100_000_001, unit: 1 }
  ])
  const target = 76_543_210
  let current = groups[0]
  for (let unit = 10_000_000; unit >= 1; unit /= 10) {
    const children = turnChildren(current)
    checkCover(children, current.start, current.end)
    assert.equal(children.length, 10)
    current = children.find(g => g.start <= target && target < g.end)
    assert.equal(current.unit, unit)
  }
  assert.equal(current.start, target)
  assert.deepEqual(turnChildren(current), [])
})

test('不满整组的尾部直接降级，子组不会越过末轮', () => {
  for (const [tail, unit] of [[1, 1], [6, 10], [10, 10], [17, 100], [100, 100], [103, 1000], [10203, 100000]]) {
    const start = 100_000_000, end = start + tail
    let group = turnMarkers(end, 0).at(-1)
    assert.deepEqual(group, { start, end, unit })
    while (group.unit > 1) {
      const children = turnChildren(group)
      checkCover(children, group.start, end)
      assert.ok(children.length >= 2 && children.length <= 10)
      group = children.at(-1)
    }
    assert.equal(group.start, end - 1)
  }
})
