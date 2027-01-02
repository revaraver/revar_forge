'use strict'
const test = require('node:test')
const assert = require('node:assert/strict')
const { buildSync } = require('esbuild')

const bundle = buildSync({
  stdin: { resolveDir: __dirname, contents: `
    export * from '../src/dockState.js'
  ` },
  platform: 'node', format: 'cjs', bundle: true, write: false
})
const loaded = { exports: {} }
new Function('module', 'exports', 'require', bundle.outputFiles[0].text)(loaded, loaded.exports, require)
const {
  overview, DOCK_VERSION, dockLayout, hydrateDock, serializeDock,
  setDockVisibility, openDockTab, withoutConversation, closeDockTab
} = loaded.exports

const tab = (key, kind = 'file') => ({ key, kind })

test('无存储默认关闭，回退到 overview', () => {
  assert.deepEqual(hydrateDock(undefined), {
    tabs: [overview], key: 'overview', show: false, width: 460, reveal: undefined, full: false
  })
  assert.equal(hydrateDock(null).show, false)
  assert.equal(hydrateDock('').show, false)
})

test('损坏 JSON、非对象与空 tabs 安全回退', () => {
  for (const raw of ['{bad', 42, 'str', [], { version: 2, showcase: true }]) {
    const state = hydrateDock(raw)
    assert.deepEqual(state.tabs, [overview])
    assert.equal(state.key, 'overview')
    assert.equal(state.show, false)
    assert.equal(state.width, 460)
  }
  const empty = hydrateDock({ version: 2, tabs: [], key: 'x', show: true, width: 300 })
  assert.deepEqual(empty.tabs, [overview])
  assert.equal(empty.key, 'overview')
  assert.equal(empty.show, true)
  assert.equal(empty.width, 300)
})

test('旧版 show:true 强制关闭，保留 tabs/key/width/reveal，序列化为 v2 show:false', () => {
  const tabs = [tab('file:a'), tab('chat:1', 'chat')]
  const reveal = { key: 'chat:1', previous: 'file:a' }
  for (const legacy of [{ tabs, key: 'file:a', show: true, width: 520, reveal }, { ...{ tabs, key: 'file:a', show: true, width: 520, reveal }, version: 1 }]) {
    const state = hydrateDock(JSON.stringify(legacy))
    assert.equal(state.show, false)
    assert.deepEqual(state.tabs, tabs)
    assert.equal(state.key, 'file:a')
    assert.equal(state.width, 520)
    assert.deepEqual(state.reveal, reveal)
    const out = JSON.parse(serializeDock(state))
    assert.equal(out.version, 2)
    assert.equal(out.version, DOCK_VERSION)
    assert.equal(out.show, false)
    assert.deepEqual(out.tabs, tabs)
    assert.equal(out.key, 'file:a')
    assert.equal(out.width, 520)
    assert.deepEqual(out.reveal, reveal)
  }
})

test('恢复旧精简监控和完整监控时共用一个插件标签，保留返回目标', () => {
  const old = { key: 'monitor:compact', kind: 'monitor', compact: true, pluginId: 'local-comfyui', sidecarId: 'comfy_monitor' }
  const current = { ...old, kind: 'sidecar', compact: false, key: 'sidecar:local-comfyui:comfy_monitor', title: 'ComfyUI Monitor' }
  const state = hydrateDock({ version: 2, tabs: [overview, old, current], key: old.key, show: true,
    reveal: { key: old.key, previous: 'overview' } })
  assert.deepEqual(state.tabs, [overview, current])
  assert.equal(state.key, current.key)
  assert.equal(state.reveal.key, current.key)
  assert.equal(closeDockTab(state, current.key).key, 'overview')
  assert.deepEqual(hydrateDock(null, { pop: { tab: old } }).tabs, [current])
})

test('v2 尊重 show:true 与 show:false', () => {
  const tabs = [tab('file:a')]
  const shown = hydrateDock(JSON.stringify({ version: 2, tabs, key: 'file:a', show: true, width: 500 }))
  assert.equal(shown.show, true)
  assert.equal(shown.width, 500)
  assert.equal(JSON.parse(serializeDock(shown)).show, true)

  const hidden = hydrateDock({ version: 2, tabs, key: 'file:a', show: false, width: 500 })
  assert.equal(hidden.show, false)
  assert.equal(JSON.parse(serializeDock(hidden)).show, false)
})

test('pop 强制显示并可选宽度', () => {
  const pop = { tab: tab('file:pop'), width: 600 }
  const state = hydrateDock(JSON.stringify({ version: 2, tabs: [tab('file:a')], key: 'file:a', show: false }), { pop })
  assert.deepEqual(state.tabs, [pop.tab])
  assert.equal(state.key, 'file:pop')
  assert.equal(state.show, true)
  assert.equal(state.width, 600)
  assert.equal(state.full, false)
  const noWidth = hydrateDock(undefined, { pop: { tab: pop.tab } })
  assert.equal(noWidth.width, 460)
  assert.equal(noWidth.show, true)
})

test('独立窗恢复保留后开的终端和当前标签，不重开已关闭的原始标签', () => {
  const pop = { tab: tab('file:original'), width: 680 }
  const terminal = tab('cli-123', 'terminal')
  const review = { ...tab('browser:diff-review', 'browser'), review: { callback() {} } }
  let state = hydrateDock(null, { pop })
  state = openDockTab(openDockTab(state, review), terminal)
  state = closeDockTab(state, pop.tab.key)
  const recoveredLayout = structuredClone(dockLayout(state))
  const restored = hydrateDock(null, { pop, recoveredLayout })
  assert.deepEqual(restored.tabs, [tab(review.key, review.kind), terminal])
  assert.equal(restored.key, terminal.key)
  assert.equal(restored.width, 680)
  assert.equal(restored.show, true)
  assert.deepEqual(hydrateDock(null, { pop }).tabs, [pop.tab])
})

test('quiet open 不展开面板、不改 show/reveal，但注册并切换 tab', () => {
  const hidden = hydrateDock(JSON.stringify({
    version: 2, tabs: [tab('file:a')], key: 'file:a', show: false, width: 460, reveal: { key: 'file:a', previous: 'overview' }
  }))
  const added = openDockTab(hidden, tab('monitor:1', 'monitor'), { reveal: false })
  assert.equal(added.show, false)
  assert.deepEqual(added.reveal, hidden.reveal)
  assert.equal(added.key, 'monitor:1')
  assert.deepEqual(added.tabs.map(t => t.key), ['file:a', 'monitor:1'])
  assert.equal(hidden.tabs.length, 1)

  const updated = openDockTab(added, { key: 'monitor:1', kind: 'monitor', title: 'Updated' }, { reveal: false })
  assert.equal(updated.key, 'monitor:1')
  assert.equal(updated.tabs.find(t => t.key === 'monitor:1').title, 'Updated')
  assert.equal(updated.show, false)
  assert.deepEqual(updated.reveal, hidden.reveal)
})

test('主动 open 从隐藏展开并设置 reveal，已显示打开不覆盖 reveal', () => {
  const hidden = hydrateDock({ version: 2, tabs: [tab('file:a')], key: 'file:a', show: false, width: 460 })
  const opened = openDockTab(hidden, tab('chat:1', 'chat'))
  assert.equal(opened.show, true)
  assert.equal(opened.key, 'chat:1')
  assert.deepEqual(opened.reveal, { key: 'chat:1', previous: 'file:a' })

  const reopened = openDockTab(opened, tab('sidecar:1', 'sidecar'))
  assert.equal(reopened.show, true)
  assert.equal(reopened.key, 'sidecar:1')
  assert.deepEqual(reopened.reveal, { key: 'chat:1', previous: 'file:a' })
})

test('close 最后一个 tab 回到 overview 并隐藏', () => {
  const only = hydrateDock({ version: 2, tabs: [tab('file:a')], key: 'file:a', show: true, width: 512, reveal: { key: 'file:a', previous: 'overview' } })
  const closed = closeDockTab(only, 'file:a')
  assert.deepEqual(closed.tabs, [overview])
  assert.equal(closed.key, 'overview')
  assert.equal(closed.show, false)
  assert.equal(closed.reveal, undefined)
  assert.equal(closed.width, 512)
  assert.deepEqual(closed.tabs, [overview], '原状态不被修改')

  const noChange = closeDockTab(only, 'missing')
  assert.deepEqual(noChange, only)
})

test('withoutConversation 移除匹配的 chat tab，保留其他 tab', () => {
  const state = hydrateDock({
    version: 2,
    tabs: [tab('file:a'), { key: 'chat:1', kind: 'chat', sessionId: 's1' }, { key: 'chat:2', kind: 'chat', sessionId: 's2' }],
    key: 'file:a', show: true, width: 480
  })
  const next = withoutConversation(state, 's1')
  assert.deepEqual(next.tabs.map(t => t.key), ['file:a', 'chat:2'])
  assert.equal(next.key, 'file:a')
  assert.equal(next.show, true)
})

test('width 迁移：非法宽度回退 460，合法宽度保留', () => {
  const tabs = [tab('file:a')]
  for (const width of [undefined, 0, -100, 'abc', null, NaN]) {
    const state = hydrateDock({ version: 2, tabs, key: 'file:a', show: false, width })
    assert.equal(state.width, 460)
    assert.equal(JSON.parse(serializeDock(state)).width, 460)
  }
  const kept = hydrateDock({ tabs, key: 'file:a', width: 777 })
  assert.equal(kept.width, 777)
  assert.equal(JSON.parse(serializeDock(kept)).version, 2)
  assert.equal(JSON.parse(serializeDock(kept)).show, false)
})

test('setDockVisibility 重置 full/reveal 并更新 show', () => {
  const shown = hydrateDock({ version: 2, tabs: [tab('file:a')], key: 'file:a', show: true, reveal: { key: 'file:a', previous: 'overview' }, full: true })
  const hidden = setDockVisibility(shown, false)
  assert.equal(hidden.show, false)
  assert.equal(hidden.full, false)
  assert.equal(hidden.reveal, undefined)
  assert.equal(setDockVisibility(hidden, true).show, true)
})
