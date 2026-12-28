'use strict'
const { before, test } = require('node:test')
const assert = require('node:assert/strict')

let sidebar
before(async () => { sidebar = await import('../src/sidebarSort.mjs') })

function entry(key, updated, lastPrompt, data = {}) {
  return { key, updated, lastPrompt, data }
}
function order(entries, mode, field, meta) {
  const rows = entries.map(row => ({ ...row, data: meta?.[row.key] || row.data }))
  return rows.sort(sidebar.sidebarCompare(mode, field)).map(row => row.key)
}

test('update and prompt clocks are independent and neither sort promotes busy sessions', () => {
  const { updatedTime, promptTime } = sidebar
  const session = { created: 10, updated: 40, lastPrompt: 20 }
  assert.equal(updatedTime(session, { updated: 50 }), 50)
  assert.equal(updatedTime(session, { updated: 30 }), 40)
  assert.equal(promptTime(session, { lastPrompt: 30 }, 25), 30)
  assert.equal(promptTime(session, { lastPrompt: 15 }, 25), 25)
  assert.equal(promptTime(session, { lastPrompt: 15 }, 12), 20)
  assert.equal(promptTime({ created: 10, updated: 80 }, {}), 10)
  assert.equal(updatedTime({ created: 10 }, {}), 10)
  const rows = [{ ...entry('running', 15, 14), busy: true }, entry('reply', 50, 16), entry('user', 40, 30)]
  assert.deepEqual(order(rows, 'last_updated'), ['reply', 'user', 'running'])
  assert.deepEqual(order(rows, 'last_user_prompt'), ['user', 'reply', 'running'])
})

test('Hermes keeps Home and messaging around real projects and restores the overview after a lane is filtered out', async () => {
  const { hermesRows } = await import('../src/hermesSidebar.mjs')
  const projects = [{key:'home', home:true}, {key:'older'}, {key:'fresh', name:'Client'}, {key:'empty'},
    {key:'chat', messaging:true}, {key:'pinned-chat', messaging:true}]
  const groups = new Map([
    ['chat', [{key:'platform'}]],
    ['fresh', [{key:'change',session:{hermesLane:{key:'branch',repo:'client',name:'dev'}}},
      {key:'main',session:{hermesLane:{key:'trunk',repo:'client',name:'main'}}}]],
    ['older', [{key:'old'}]], ['home', [{key:'note'}]],
  ])
  function render(options) {
    const rows = []
    hermesRows({projects, groups, rows, closed:{branch:true}, append:entry => rows.push(entry),
      appendFolder:folder => rows.push(folder), ...options})
    return rows.map(row => row.back ? `返回 ${row.name}` : row.name || row.key)
  }
  assert.deepEqual(render({groupBy:'default'}), ['home','older','Client','empty','chat'])
  assert.deepEqual(render({groupBy:'project'}), ['home','Client','older','empty','chat'])
  assert.deepEqual(render({entered:'fresh'}), ['返回 Client','client / dev','client / main','main'])
  groups.delete('fresh')
  assert.deepEqual(render({entered:'fresh',filtered:true}), ['home','older','chat'])
})

test('legacy recent layouts retain rank zero, explicit choices win after reload', () => {
  const legacy = sidebar.sidebarLayout({ recent: true, meta: { a: { order: 0 }, b: { pinOrder: 0 } } })
  assert.equal(legacy.groupBy, 'none')
  assert.equal(legacy.sortBy, 'custom')
  assert.equal(legacy.pinSortBy, 'custom')
  const changed = { ...legacy, sortBy: 'last_user_prompt', pinSortBy: 'last_updated', groupBy: 'status', filters: { days: 14, plugins: false } }
  const saved = sidebar.sidebarLayout(JSON.parse(JSON.stringify(changed)))
  assert.equal(saved.groupBy, 'default')
  assert.equal(saved.sortBy, 'last_user_prompt')
  assert.equal(saved.pinSortBy, 'last_updated')
  assert.deepEqual(saved.filters, { ...sidebar.defaultFilters, days: 14, plugins: false })
  assert.deepEqual(saved.meta, legacy.meta)
})

test('manual order freezes the current prompt order, with new conversations above it by update time', () => {
  const a = entry('a', 90, 10), b = entry('b', 40, 20)
  const meta = sidebar.saveOrder({}, [b, a], 'order')
  const rows = [a, b, entry('new', 25, 15), entry('later', 30, 12)]
  assert.deepEqual(order(rows, 'last_updated', 'order', meta), ['a', 'b', 'later', 'new'])
  assert.deepEqual(order(rows, 'custom', 'order', meta), ['later', 'new', 'b', 'a'])
})

test('first drag from prompt sort preserves hidden and unrelated project slots', () => {
  const a = entry('a', 30, 30), other = entry('other', 50, 25), hidden = entry('hidden', 40, 22), b = entry('b', 20, 20)
  const all = [a, other, hidden, b]
  const meta = sidebar.moveWithinGroup({}, all, [a, b], b, a, false, 'order')
  assert.deepEqual(order(all, 'custom', 'order', meta), ['b', 'other', 'hidden', 'a'])
  assert.deepEqual(all, [a, other, hidden, b])
})

test('a later drag preserves previously saved slots in unrelated groups and retains session metadata', () => {
  const a = entry('a', 30, 30, { order: 1, cwd: 'my-project' }), other = entry('other', 20, 20, { order: 0 })
  const b = entry('b', 10, 10, { order: 2 })
  const all = [a, other, b]
  const before = { a: a.data, other: other.data, b: b.data, archived: { archived: true } }
  const after = sidebar.moveWithinGroup(before, all, [a, b], a, b, true, 'order')
  assert.deepEqual(order(all, 'custom', 'order', after), ['other', 'b', 'a'])
  assert.deepEqual(after.a, { order: 2, cwd: 'my-project' })
  assert.deepEqual(after.archived, { archived: true })
  assert.equal(before.a.order, 1)
})

test('pin drag changes only pin ranks, supports dropping on the heading, and ignores ineffective moves', () => {
  const a = entry('a', 3, 1, { pinned: true, order: 0 }), b = entry('b', 2, 2), c = entry('c', 1, 3)
  const pins = [a, b, c]
  const move = (source, target, after) => sidebar.moveWithinGroup({ a: a.data }, pins, pins, source, target, after, 'pinOrder')
  const meta = move(c, null, false)
  assert.deepEqual(order(pins, 'custom', 'pinOrder', meta), ['c', 'a', 'b'])
  assert.deepEqual(meta.a, { pinned: true, order: 0, pinOrder: 1 })
  assert.equal(move(a, a, true), undefined)
  assert.equal(move(b, a, true), undefined)
  assert.equal(move(a, b, false), undefined)
  assert.equal(move(a, entry('other', 4, 4), false), undefined)
})

test('rolling activity windows include their exact boundary and keep unknown timestamps', () => {
  const now = Date.UTC(2026, 11, 15, 14, 35)
  for (const days of [7, 14, 30]) {
    const limit = now - days * 86400000
    const matches = updated => sidebar.matchesSidebarFilters({ session: {}, updated }, { ...sidebar.defaultFilters, days }, now)
    assert.equal(matches(limit), true)
    assert.equal(matches(limit - 1), false)
    assert.equal(matches(0), true)
  }
})

test('activity, environment and the two independent type filters intersect', () => {
  const now = 30 * 86400000
  const filters = { days: 7, environment: 'remote', plugins: false, automations: false }
  const matches = (session, changes, updated = now) => sidebar.matchesSidebarFilters({ session: { source: 'agy', ...session }, updated }, { ...filters, ...changes }, now)
  assert.equal(matches({ cloud: true }), true)
  assert.equal(matches({ cloud: true }, {}, 1), false)
  assert.equal(matches({}), false)
  assert.equal(matches({}, { environment: 'local' }), true)
  assert.equal(matches({ cloud: true }, { environment: 'local' }), false)
  assert.equal(matches({ cloud: true, isAutomation: true }, { plugins: true }), false)
  assert.equal(matches({ cloud: true, isPlugin: true }, { automations: true }), false)
  assert.equal(matches({ isAutomation: true }, sidebar.defaultFilters, 1), true)
  assert.equal(matches({ cloud: true, isPlugin: true }, sidebar.defaultFilters), true)
})

test('fixed project order survives replies and filtering while project mode follows the chosen clock', () => {
  const {folderOrder,moveFolder,projectForest,sidebarLayout}=sidebar
  const orderedFolders = (groups,groupBy,sortBy,order) => keys(projectForest(groups,new Map(),groupBy,sortBy,order))
  const layout=sidebarLayout({meta:{}})
  assert.equal(layout.groupBy,'default')
  assert.equal(layout.sortBy,'default')
  const a={...entry('a',50,10),session:{created:1}}, b={...entry('b',30,20),session:{created:2}}
  const groups=new Map([['pinned',[]],['A',[a]],['B',[b]],['empty',[]]])
  const initial=folderOrder(undefined,['A','B','empty'])
  const order=moveFolder(initial,'A','B',true)
  assert.deepEqual(order,['B','A','empty'])
  assert.equal(folderOrder(order,['A','B']),order)
  assert.deepEqual(orderedFolders(groups,'default','last_updated',order),order)
  assert.deepEqual(orderedFolders(groups,'project','last_updated',order),initial)
  assert.deepEqual(orderedFolders(groups,'project','created',order),order)
  b.updated=80
  assert.deepEqual(orderedFolders(groups,'project','default',order),order)
  assert.deepEqual(orderedFolders(groups,'project','last_updated',order),order)
  assert.deepEqual(orderedFolders(groups,'default','last_updated',initial),initial)
  assert.deepEqual(orderedFolders(new Map([['empty',[]],['B',[b]]]),'default','custom',order),['B','empty'])
})

function projectEntry(key, updated, created, lastPrompt) {
  return { ...entry(key, updated, lastPrompt), session: { created } }
}

const keys = nodes => nodes.map(node => node.key)

test('手动排序捕获各层当前顺序，包括折叠后代，保留筛选隐藏位置', () => {
  const a = projectEntry('a', 5, 70, 7), b = projectEntry('b', 70, 1, 55)
  const groups = new Map([['A',[]],['B',[b]],['C',[]],['X',[a]],['Y',[projectEntry('y',30,1,25)]],['Z',[]]])
  const projects = new Map(['X','Y','Z'].map(key => [key,{parentKey:'A'}]))
  const order = ['A','X','hidden','Y','B','C','Z']
  const show = (mode, saved) => sidebar.projectForest(groups,projects,'project',mode,saved)
  const frozen = sidebar.captureFolderOrder(order, show('last_updated',order))
  assert.deepEqual(frozen,['B','Y','hidden','X','A','C','Z'])
  a.busy = true
  a.updated = a.lastPrompt = 100
  for (const mode of ['default','created','last_user_prompt','last_updated']) {
    const sorted = show(mode, order)
    assert.deepEqual(keys(sorted),['A','B','C'])
    assert.deepEqual(keys(sorted[0].children),['X','Y','Z'])
  }
  groups.set('new',[])
  const saved = sidebar.folderOrder(frozen,groups.keys())
  const roots = show('custom',saved)
  assert.deepEqual(keys(roots),['B','A','C','new'])
  assert.deepEqual(keys(roots[1].children),['Y','X','Z'])
  assert.deepEqual(keys(show('custom',sidebar.moveFolder(saved,'X','Y',false))[1].children),['X','Y','Z'])
})

test('合并手动模式优先保留当前顺序，置顶顺序独立，未编排的新对话排在前面', () => {
  const meta = {a:{order:0,fullOrder:1,pinned:true,pinOrder:0},b:{order:1,fullOrder:0},c:{order:2},'session:agy:1':{order:8,fullOrder:4}}
  const old = {meta,sortBy:'fullManual',agy:{sortBy:'custom'},projectPins:{omp:['X']},projectOrder:{omp:['Y','X']}}
  const saved = sidebar.sidebarLayout(old)
  assert.equal(saved.sortBy,'custom')
  assert.deepEqual(saved.meta,{a:{order:1,pinned:true,pinOrder:0},b:{order:0},c:{},'session:agy:1':{order:8}})
  const entries = [entry('a',100),entry('b',80),entry('c',3),entry('new',10)]
  assert.deepEqual(order(entries,saved.sortBy,'order',saved.meta),['new','c','b','a'])
  assert.deepEqual(sidebar.sidebarLayout(JSON.parse(JSON.stringify(saved))),saved)
  const manual = sidebar.sidebarLayout({...old,sortBy:'custom',agy:{sortBy:'fullManual'}})
  assert.equal(manual.meta.a.order,0)
  assert.equal(manual.agy.sortBy,'custom')
  assert.equal(manual.meta['session:agy:1'].order,4)
  assert.equal(meta.a.fullOrder,1)
})

// Like Sidebar, sort raw input first and retain only the displayed keys.
function listView(mode, scope = 'none') {
  let previous
  return entries => {
    const display = sidebar.sidebarOrder(mode, previous)
    const sorted = entries.slice().sort(sidebar.sidebarCompare(mode))
    const result = display.arrange(scope, sorted)
    previous = display.next
    return keys(result)
  }
}

for (const mode of ['default', 'last_updated']) {
  test(`${mode}: starting, streaming, waiting and settling below an active row never pass it`, () => {
    const show = listView(mode)
    const a = { ...entry('A', 20), busy: true }
    const idle = entry('idle', 30)
    assert.deepEqual(show([a, entry('B', 10), idle]), ['idle', 'A', 'B'])
    let time = 40
    for (const state of [{busy:true}, {busy:true}, {busy:true, waiting:true}, {waiting:true}, {completed:true, unread:true}, {error:'failed'}]) {
      const b = { ...entry('B', time++), ...state }
      assert.deepEqual(show([b, idle, {...a}]), ['idle', 'A', 'B'])
    }
    // A itself can rise above the idle row. Then B can pass that idle row too.
    a.updated = 50
    assert.deepEqual(show([entry('B', 60), a, idle]), ['A', 'B', 'idle'])
    a.busy = false
    assert.deepEqual(show([a, idle, entry('B', 60)]), ['B', 'A', 'idle'])
  })

  test(`${mode}: concurrent turns release independently and use the last display, not the initial order`, () => {
    const show = listView(mode)
    const a = entry('A', 40), x = entry('X', 30), b = entry('B', 20), c = entry('C', 10)
    const rows = [a, x, b, c]
    assert.deepEqual(show(rows), ['A', 'X', 'B', 'C'])
    a.busy = b.busy = c.busy = true
    b.updated = 60
    c.updated = 70
    assert.deepEqual(show(rows), ['A', 'B', 'C', 'X'])
    x.updated = 80
    assert.deepEqual(show(rows), ['A', 'B', 'C', 'X'])
    b.busy = false
    assert.deepEqual(show(rows), ['A', 'C', 'X', 'B'])
    a.busy = false
    assert.deepEqual(show(rows), ['C', 'X', 'B', 'A'])
    c.busy = false
    assert.deepEqual(show(rows), ['X', 'C', 'B', 'A'])
  })
}

test('all four-row time permutations and active sets select the newest eligible row at each step', () => {
  function permutations(items) {
    if (!items.length) return [[]]
    return items.flatMap(key => permutations(items.filter(x => x !== key)).map(rest => [key, ...rest]))
  }
  const previous = ['A','B','C','D']
  for (const newest of permutations(previous)) {
    for (let mask = 0; mask < 16; mask++) {
      const busy = key => !!(mask & (1 << previous.indexOf(key)))
      const sorted = newest.map((key, i) => ({...entry(key, 4-i), busy:busy(key)}))
      const display = sidebar.sidebarOrder('default', new Map([['none',previous]]))
      const actual = keys(display.arrange('none',sorted))
      // Reference rule: eligible rows end at the first remaining active row.
      const remaining = previous.slice(), expected = []
      while (remaining.length) {
        const first = remaining.findIndex(busy)
        const eligible = first < 0 ? remaining : remaining.slice(0,first+1)
        const pick = newest.find(key => eligible.includes(key))
        expected.push(pick)
        remaining.splice(remaining.indexOf(pick),1)
      }
      assert.deepEqual(actual, expected, `time ${newest}, busy ${previous.filter(busy)}`)
    }
  }
})

test('pending dialogs can overlap busy or stand alone, while terminal badges release the order', async () => {
  const { visibleActivity } = await import('../src/activityState.js')
  const show = listView('default')
  const a = entry('A', 20), b = entry('B', 10)
  assert.deepEqual(show([a,b]), ['A','B'])
  b.updated = 30
  for (const busy of [true, false]) {
    const status = visibleActivity(undefined, {busy, pending:['dialog']})
    assert.equal(status.waiting, true)
    assert.deepEqual(show([b, {...a, ...status}]), ['A','B'])
  }
  assert.deepEqual(show([{...a, unread:true, completed:true, error:'failed'}, b]), ['B','A'])
})

test('ties survive snapshot permutations, new rows use their clock and missing guards disappear', () => {
  const show = listView('last_updated')
  const a = {...entry('draft', 20), session:{id:'tab'}, busy:true}, b = entry('B', 10)
  assert.deepEqual(show([a,b]), ['draft','B'])
  const connected = {...a, key:'saved'}
  b.updated = 20
  assert.deepEqual(show([b,connected]), ['saved','B'])
  b.updated = 40
  const fresh = entry('new', 30)
  assert.deepEqual(show([b,fresh,connected]), ['new','saved','B'])
  assert.deepEqual(show([fresh,b]), ['B','new'])
})

test('pin, project and filtered views have independent orders and manual ranks freeze visible slots', () => {
  const a = {...entry('A', 10), busy:true}, b = entry('B', 60), hidden = entry('hidden', 50)
  const c = {...entry('C', 20), busy:true}, d = entry('D', 40), pin = entry('pin', 80)
  const prior = new Map([['left',['A','B']], ['right',['C','D']], ['pinned',['pin']]])
  const view = sidebar.sidebarOrder('default', prior)
  const groups = new Map([
    ['left',view.arrange('left',[b,a])], ['right',view.arrange('right',[d,c])],
    ['pinned',view.arrange('pinned',[pin])],
  ])
  const all = [b,hidden,d,c,a]
  const slots = sidebar.displaySlots(all, groups)
  assert.deepEqual(keys(slots), ['A','hidden','C','D','B'])
  assert.deepEqual(order(all, 'custom', 'order', sidebar.saveOrder({}, slots, 'order')), keys(slots))
  assert.deepEqual(keys(view.arrange('pinned',[b,a,pin].sort(sidebar.sidebarCompare('default')))), ['pin','B','A'])
  const filtered = sidebar.sidebarOrder('default')
  assert.deepEqual(keys(filtered.arrange('left',[b,a])), ['B','A'])
  assert.deepEqual(keys(sidebar.sidebarOrder('default', view.next).arrange('left',[b,a])), ['A','B'])
  assert.deepEqual(prior.get('pinned'), ['pin'])
})

test('creation, prompt and manual sort ignore active rows even with a previous display', () => {
  const a = {...projectEntry('A', 90, 10, 10), busy:true, data:{order:1}}
  const b = {...projectEntry('B', 20, 30, 40), data:{order:0}}
  for (const mode of ['created','last_user_prompt','custom']) {
    const display = sidebar.sidebarOrder(mode, new Map([['none',['A','B']]]))
    const sorted = [a,b].sort(sidebar.sidebarCompare(mode))
    assert.deepEqual(keys(display.arrange('none',sorted)), ['B','A'])
  }
})

test('an active descendant protects every sibling level, including when it is not the newest row', () => {
  const projects = new Map([
    ['branch',{parentKey:'root'}], ['side',{parentKey:'root'}],
    ['A',{parentKey:'branch'}], ['B',{parentKey:'branch'}], ['otherChild',{parentKey:'other'}],
  ])
  for (const mode of ['default','last_updated']) {
    const a = {...entry('running', 10), busy:true}
    const b = entry('lower', 40), side = entry('side', 30), other = entry('other', 20)
    const groups = new Map([
      ['other',[]], ['otherChild',[other]], ['root',[]], ['side',[side]], ['branch',[]],
      ['B',[b]], ['A',[entry('newer', 50),a]],
    ])
    let previous
    function levels() {
      const display = sidebar.sidebarOrder(mode, previous)
      const roots = sidebar.projectForest(groups, projects, 'project', mode, [], display)
      previous = display.next
      const root = roots.find(node => node.key === 'root')
      const branch = root.children.find(node => node.key === 'branch')
      return [keys(roots),keys(root.children),keys(branch.children)]
    }
    const original = [['root','other'],['branch','side'],['A','B']]
    assert.deepEqual(levels(), original)
    b.updated = 60
    side.updated = 70
    other.updated = 80
    assert.deepEqual(levels(), original)
    a.busy = false
    assert.deepEqual(levels(), [['other','root'],['side','branch'],['B','A']])
  }
})

test('Fuse captains protect their head and project without contributing timestamps or changing dispatch order', () => {
  const show = listView('last_updated', 'pinned')
  let previous
  function render(status, state, updated) {
    const head = {...entry('head', 30), sid:'head'}
    const first = {...entry('first', 100), sid:'first', ...state}
    const second = {...entry('second', 200), sid:'second'}
    const idle = entry('idle', 40), other = entry('other', updated)
    sidebar.linkFuseEntries([second,first,head], [
      {sid:'first',rootSid:'head',status}, {sid:'second',rootSid:'head',status:'completed'},
    ])
    assert.equal(first.root, head)
    assert.equal(second.root, head)
    assert.ok(first.fuseRank < second.fuseRank)
    assert.equal(head.updated, 30)
    assert.equal(head.busy, undefined)
    const display = sidebar.sidebarOrder('default', previous)
    const groups = new Map([['idle',[idle]],['head',[head]],['other',[other]]])
    const roots = sidebar.projectForest(groups, new Map(), 'project', 'default', [], display)
    previous = display.next
    const result = show([head,other,idle])
    assert.deepEqual(keys(roots), result)
    return result
  }
  const initial = ['idle','head','other']
  assert.deepEqual(render('completed', {}, 20), initial)
  for (const status of ['starting','running','recovering']) {
    assert.deepEqual(render(status, {worker:{}}, 50), initial)
  }
  assert.deepEqual(render('completed', {busy:true}, 50), initial)
  assert.deepEqual(render('completed', {waiting:true}, 50), initial)
  assert.deepEqual(render('completed', {worker:{}}, 50), ['other','idle','head'])
  assert.deepEqual(render('completed', {}, 20), initial)
  assert.deepEqual(render('running', {}, 50), ['other','idle','head'])
})

test('a reply in a grandchild reorders siblings and both ancestors by update time', () => {
  const reply = projectEntry('reply', 20, 10, 15)
  const groups = new Map([
    ['other', [projectEntry('other', 120, 95, 50)]], ['root', [projectEntry('direct', 35, 5, 10)]],
    ['side', [projectEntry('side', 100, 70, 60)]], ['branch', []],
    ['first', [projectEntry('first', 90, 85, 30)]], ['second', [reply]],
  ])
  const projects = new Map([
    ['side', { parentKey: 'root' }], ['branch', { parentKey: 'root' }],
    ['first', { parentKey: 'branch' }], ['second', { parentKey: 'branch' }],
  ])
  function levels(mode) {
    const roots = sidebar.projectForest(groups, projects, 'project', mode, [...groups.keys()])
    const root = roots.find(node => node.key === 'root')
    const branch = root.children.find(node => node.key === 'branch')
    assert.equal(root.entries, groups.get('root'))
    assert.deepEqual(branch.entries, [])
    assert.equal(root.all.length, 4)
    return [keys(roots), keys(root.children), keys(branch.children)]
  }
  assert.deepEqual(levels('default'), [['other', 'root'], ['side', 'branch'], ['first', 'second']])
  reply.updated = 150
  for (const mode of ['default', 'last_updated']) {
    assert.deepEqual(levels(mode), [['root', 'other'], ['branch', 'side'], ['second', 'first']])
  }
  assert.deepEqual(levels('created'), [['other', 'root'], ['branch', 'side'], ['first', 'second']])
  assert.deepEqual(levels('last_user_prompt'), [['root', 'other'], ['side', 'branch'], ['first', 'second']])
  reply.lastPrompt = 140
  assert.deepEqual(levels('last_user_prompt'), [['root', 'other'], ['branch', 'side'], ['second', 'first']])
})

test('manual and default grouping apply saved project order at every level, including empty folders', () => {
  const groups = new Map([
    ['A', [projectEntry('a', 90, 80, 85)]], ['B', [projectEntry('b', 30, 20, 25)]],
    ['child', [projectEntry('c', 60, 40, 50)]], ['empty', []],
  ])
  const projects = new Map([['child', { parentKey: 'A' }], ['empty', { parentKey: 'A' }]])
  const saved = ['B', 'hidden', 'A', 'empty', 'child']
  for (const mode of ['default', 'last_updated', 'created', 'last_user_prompt', 'custom']) {
    const roots = sidebar.projectForest(groups, projects, 'default', mode, saved)
    assert.deepEqual(keys(roots), ['B', 'A'])
    assert.deepEqual(keys(roots[1].children), ['empty', 'child'])
  }
  const custom = sidebar.projectForest(groups, projects, 'project', 'custom', saved)
  assert.deepEqual(keys(custom), ['B', 'A'])
  assert.deepEqual(keys(custom[1].children), ['empty', 'child'])
  assert.deepEqual(saved, ['B', 'hidden', 'A', 'empty', 'child'])
})

test('equal project clocks keep insertion order and empty subtrees follow even zero timestamps', () => {
  const saved = ['empty2', 'empty1', 'B', 'A', 'zero']
  for (const [mode, updated] of [['created', 90], ['last_user_prompt', 90], ['default', 80], ['last_updated', 80]]) {
    const groups = new Map([
      ['empty1', []], ['A', [projectEntry('a', 80, 10, 20)]], ['empty2', []],
      ['B', [projectEntry('b', updated, 10, 20)]], ['zero', [projectEntry('zero', 0, 0, 0)]],
    ])
    const roots = sidebar.projectForest(groups, new Map(), 'project', mode, saved)
    assert.deepEqual(keys(roots), ['A', 'B', 'zero', 'empty1', 'empty2'])
  }
})

test('only visible descendants affect project order after filtering', () => {
  const projects = new Map([['child', { parentKey: 'root' }]])
  const recent = projectEntry('recent', 90, 50, 60)
  recent.session.source = 'agy'
  recent.session.isPlugin = true
  const older = projectEntry('older', 20, 5, 10)
  older.session.source = 'agy'
  const groups = new Map([
    ['pinned', [projectEntry('pin', 100, 80, 90)]], ['root', []],
    ['child', [recent, older]], ['other', [projectEntry('other', 50, 30, 40)]],
  ])
  const saved = ['root', 'child', 'other']
  const forest = () => sidebar.projectForest(groups, projects, 'project', 'default', saved)
  assert.deepEqual(keys(forest()), ['root', 'other'])
  groups.delete('child') // Hidden projects can still be present in projects and saved order.
  const hidden = forest()
  assert.deepEqual(keys(hidden), ['other', 'root'])
  assert.deepEqual(hidden[1].children, [])
  assert.deepEqual(hidden[1].all, [])
  const filters = { ...sidebar.defaultFilters, plugins: false }
  groups.set('child', [recent, older].filter(row => sidebar.matchesSidebarFilters(row, filters, 100)))
  const roots = forest()
  assert.deepEqual(keys(roots), ['other', 'root'])
  assert.deepEqual(keys(roots[1].children), ['child'])
  assert.deepEqual(roots[1].all, [older])
})

test('inclusive local dates apply to Forge, OMP and Hermes independently of Antigravity filters', () => {
  const filters={...sidebar.defaultFilters,days:'range',start:'2026-12-07',end:'2026-12-07',environment:'remote',plugins:false}
  const start=+new Date(2026,11,7),end=+new Date(2026,11,8)
  for (const source of ['omp', 'omp-legacy', 'hermes']) {
    const match=(updated,extra)=>sidebar.matchesSidebarFilters({session:{source},updated},{...filters,...extra},Date.now())
    assert(!match(start-1));assert(match(start));assert(match(end-1));assert(!match(end))
    assert(match(start-1,{start:''}));assert(match(end,{end:''}));assert(!match(0))
  }
})
