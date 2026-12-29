'use strict'

const test = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const path = require('node:path')
const os = require('node:os')
const { randomUUID } = require('node:crypto')
const { createTopics } = require('./topics.cjs')

function fixture(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'forge-topics-'))
  t.after(() => fs.rmSync(root, { recursive: true, force: true, maxRetries: 5 }))
  const dataDir = path.join(root, 'profile')
  const events = []
  const open = () => createTopics({ dataDir, broadcast: event => events.push(event) })
  return { ...open(), open, events, dataDir }
}

const find = (group, sid) => group.members.find(m => m.sid === sid)
const acknowledge = (run, sid, { groupId, version }) => run({ op: 'ack', groupId, version }, sid)

test('负责人可为其他成员设置模板，岗位改名不提权，人工可调整负责人，工程只读传给研究下级', t => {
  const {run,access,attach,open} = fixture(t)
  const [owner,a,b,c] = Array.from({length:4},()=>randomUUID())
  assert.equal(access(a).grouped,false)
  const groupId = run({op:'create',name:'游戏',members:[{sid:a,role:'参谋',parentSid:null},{sid:b,role:'音乐'}]},owner).group.id
  const set = {op:'permissions',profile:'advisor',sid:a,overrides:{evidence:false}}
  assert.equal(access(a).profile,'executor')
  assert.throws(()=>run(set,a),/负责人/)
  assert.throws(()=>run({...set,sid:owner},owner),/自己/)
  for (const overrides of [{write:1},{owner:true},['history']]) assert.throws(()=>run({...set,overrides},owner))
  const changed = run(set,owner).group
  assert.equal(find(changed,a).permissions.history,true)
  assert.equal(find(changed,a).permissions.evidence,false)
  assert.equal(access(a).write,false)
  assert.match(run({op:'brief'},a).text,/模板 参谋.*工程只读/)
  run({op:'member',sid:a,role:'指挥官'},a)
  assert.equal(open().access(a).profile,'advisor')
  assert.equal(run({op:'resolve',role:'音乐',intent:'history'},a).sessionId,b)
  assert.throws(()=>run({op:'resolve',role:'音乐',intent:'evidence'},a),/证据/)
  assert.throws(()=>run({op:'resolve',sid:b,intent:'send'},a),/无权/)
  attach(a,c,{mode:'join',role:'研究员'})
  assert.equal(access(c).write,false)
  assert.equal(run({op:'resolve',sid:c,intent:'send'},a).sessionId,c)
  assert.throws(()=>run({op:'resolve',sid:c,intent:'dispatch'},a),/只读/)
  run({...set,sid:owner,groupId,overrides:{write:false}})
  assert.equal(access(owner).write,false)
  run({...set,profile:'observer',overrides:{}},owner)
  assert.throws(()=>run({op:'note',kind:'risk',text:'意见'},a))
  assert.throws(()=>run({op:'work',text:'在看'},a))
  assert.throws(()=>attach(a,randomUUID(),{mode:'join',role:'副手'}))
  assert.throws(()=>run({op:'resolve',sid:c,intent:'send'},a))
  run({op:'disband',groupId})
  assert.equal(access(a).grouped,false)
})

test('按岗位精确寻址，同名拒绝，授权可替换、收回、过期，移出再加入不恢复授权', t => {
  const {run,authorize} = fixture(t)
  const [owner,a,b,c,foreign] = Array.from({length:5},()=>randomUUID())
  const groupId = run({op:'create',name:'项目',members:[{sid:a,role:'参谋'},{sid:b,role:'美术'},{sid:c,role:'美术'}]},owner).group.id
  run({op:'create',name:'其他'},foreign)
  const grant = {op:'grant',groupId,sid:a,targetSid:b,once:false,minutes:5}
  const call = ()=>authorize(a,b,'steer',groupId,true)
  assert.throws(()=>run({op:'resolve',role:'美术',intent:'history'},owner),/同名/)
  assert.equal(run({op:'resolve',sid:b,intent:'evidence'},owner).sessionId,b)
  assert.throws(()=>run({op:'resolve',sid:foreign,intent:'history'},owner))
  for (const fields of [{targetSid:a},{targetSid:foreign},{minutes:0},{minutes:1441},{once:'no'}]) assert.throws(()=>run({...grant,...fields}))
  assert.throws(()=>run(grant,a))
  const old = run(grant).group.grants[0]
  const active = run({...grant,minutes:1},owner).group.grants
  assert.equal(active.length,1)
  assert.notEqual(active[0].id,old.id)
  assert.throws(()=>run({op:'revoke',id:old.id},owner))
  assert.throws(()=>authorize(a,c,'send',groupId))
  call(); call()
  const now = t.mock.method(Date,'now',()=>active[0].expiresAt)
  assert.throws(call,/无权/)
  assert.deepEqual(run({op:'get'},a).group.grants,[])
  now.mock.restore()
  run({op:'revoke',id:active[0].id},owner)
  assert.throws(call,/无权/)
  run(grant)
  run({op:'remove',sid:b},owner)
  run({op:'add',sid:b,role:'美术'},owner)
  assert.throws(call,/无权/)
})

test('审查意见可由决策者或用户回应，保留署名与旧版，作者下次获得增量', t => {
  const {run} = fixture(t)
  const owner=randomUUID(), sid=randomUUID()
  const groupId=run({op:'create',name:'游戏',members:[{sid,role:'监督'}]},owner).group.id
  run({op:'permissions',sid,profile:'advisor'},owner)
  for(const kind of ['decision','rule'])assert.throws(()=>run({op:'note',kind,text:'替人裁决'},sid))
  for(const kind of ['risk','objection','suggestion']) {
    const {id,version}=run({op:'note',kind,text:'缺少依据'},sid).group.notes[0]
    acknowledge(run,sid,{groupId,version})
    const reply={op:'respond',id,response:'escalated',text:'请复核'}
    assert.throws(()=>run(reply,sid))
    const note=run(reply,owner).group.notes[0]
    assert.equal(note.sid,sid)
    assert.equal(note.response.sid,owner)
    assert.equal(note.text,'缺少依据')
    const delta=run({op:'brief'},sid)
    assert.match(delta.text,/请用户裁决.*请复核/)
    acknowledge(run,sid,delta)
    assert.equal(run({op:'brief'},sid).text,'')
    const manual=run({...reply,groupId,response:'accepted',text:'同意'}).group.notes[0]
    assert.equal(manual.response.sid,null)
    assert.equal(run({op:'history'},owner).items[0].response.status,'escalated')
  }
})

test('未分组、旧调用与独立新任务都不建库，预检不建组，入组始终跟随调用者', t => {
  const { run, plan, attach, forget, dataDir, events } = fixture(t)
  const owner = randomUUID(), deputy = randomUUID(), child = randomUUID(), solo = randomUUID()
  assert.deepEqual(run({ op: 'list' }), { groups: [] })
  assert.deepEqual(run({ op: 'brief' }, owner), { text: '' })
  assert.deepEqual(run({ op: 'get', sid: owner }), { group: null })
  forget(owner)
  assert.equal(attach(owner, solo), undefined)
  assert.equal(attach(owner, solo, { mode: 'independent' }), undefined)
  assert.throws(() => plan(owner, { mode: 'join', role: '美术' }))
  assert.throws(() => plan(owner, { mode: 'new', name: '组', role: ' ' }))
  const topic = plan(owner, { mode: 'new', name: ' 设计 ', role: '副手', ownerRole: '总负责' })
  assert.equal(fs.existsSync(dataDir), false)
  const initial = attach(owner, deputy, topic)
  assert.deepEqual(initial, { groupId: initial.groupId, name: '设计', role: '副手', parentSid: owner })
  assert.throws(() => plan(deputy, topic))
  const join = plan(deputy, { mode: 'join', role: '美术' })
  assert.equal(join.groupId, initial.groupId)
  assert.deepEqual(attach(deputy, child, join), { ...initial, role: '美术', parentSid: deputy })
  const { group } = run({ op: 'get' }, child)
  assert.equal(group.ownerSid, owner)
  assert.equal(find(group, owner).role, '总负责')
  assert.equal(find(group, child).parentSid, deputy)
  assert.equal(run({ op: 'get' }, solo).group, null)
  assert.deepEqual(events, [{ type: 'topicsChanged' }, { type: 'topicsChanged' }])
  run({ op: 'disband', groupId: initial.groupId }, owner)
  run({ op: 'create', name: '其他' }, deputy)
  assert.throws(() => attach(deputy, solo, join))
  assert.equal(run({ op: 'get' }, solo).group, null)
})

test('跨组冲突、坏 UUID、重复或循环成员整笔回滚，无残留组或变更通知', t => {
  const { run, attach, events } = fixture(t)
  const sid = randomUUID(), a = randomUUID(), b = randomUUID(), busy = randomUUID()
  run({ op: 'create', sid: busy, name: '已有' })
  const create = members => run({ op: 'create', name: '尝试', sid, members })
  const member = { sid: a, role: '甲' }
  assert.throws(() => create([{ ...member, sid: 'not-a-uuid' }]))
  assert.throws(() => create([member, member]))
  assert.throws(() => create([{ ...member, parentSid: busy }]))
  assert.throws(() => create([{ ...member, parentSid: b }, { sid: b, parentSid: a, role: '乙' }]))
  assert.throws(() => create([member, { sid: busy, role: '乙' }]))
  assert.throws(() => attach(sid, busy, { mode: 'new', name: '冲突', role: '乙' }))
  assert.throws(() => run({ op: 'create', name: '伪造', sid }, a))
  assert.throws(() => run({ op: 'list' }, ''))
  assert.equal(events.length, 1)
  assert.deepEqual(run({ op: 'list' }).groups.map(g => g.ownerSid), [busy])
  const { group } = create([{ ...member, parentSid: b }, { sid: b, role: '乙' }])
  assert.throws(() => run({ op: 'member', sid: b, parentSid: a }, sid))
  assert.throws(() => run({ op: 'member', sid: a, parentSid: a }, sid))
  assert.throws(() => run({ op: 'member', sid, parentSid: b }, sid))
  assert.throws(() => run({ op: 'edit', color: 'red' }, sid))
  assert.deepEqual(run({ op: 'get' }, a).group, group)
  assert.equal(events.length, 2)
})

test('人工与负责人都可断开单条关系、重设上级或移交组，普通成员不得越权', t => {
  const { run } = fixture(t)
  const owner = randomUUID(), a = randomUUID(), b = randomUUID(), c = randomUUID(), d = randomUUID()
  const { group: { id: groupId } } = run({ op: 'create', name: '分工', tint: false, members: [
    { sid: a, role: '甲' }, { sid: b, role: '乙', parentSid: a }, { sid: c, role: '丙', parentSid: b }
  ] }, owner)
  const manual = p => run({ ...p, groupId }).group
  const loose = manual({ op: 'detach', sid: a })
  assert.equal(loose.ownerSid, owner)
  assert.equal(find(loose, a).parentSid, null)
  assert.equal(find(loose, b).parentSid, a)
  assert.equal(loose.tint, false)
  assert.equal(manual({ op: 'edit', tint: true, name: '分工二', color: '#112233' }).color, '#112233')
  manual({ op: 'member', sid: a, parentSid: owner })
  for (const p of [{ op: 'edit', tint: false }, { op: 'disband' }, { op: 'member', sid: b, parentSid: null },
    { op: 'detach', sid: c }, { op: 'remove', sid: owner }, { op: 'member', sid: a, parentSid: b },
    { op: 'add', sid: d, role: '丁', parentSid: owner }]) assert.throws(() => run(p, a))
  run({ op: 'add', sid: d, role: '丁' }, a)
  run({ op: 'member', sid: d, parentSid: b }, a)
  const detached = run({ op: 'detach', sid: b }, owner).group
  assert.equal(find(detached, b).parentSid, null)
  assert.equal(find(detached, c).parentSid, b)
  assert.equal(find(detached, d).parentSid, b)
  run({ op: 'member', sid: b, parentSid: a }, owner)
  const promoted = run({ op: 'member', sid: c, parentSid: null }, owner).group
  assert.equal(promoted.ownerSid, c)
  assert.equal(find(promoted, c).parentSid, null)
  assert.equal(find(promoted, owner).parentSid, c)
  assert.throws(() => run({ op: 'disband' }, owner))
  assert.equal(manual({ op: 'member', sid: a, parentSid: null }).ownerSid, a)
  assert.equal(run({ op: 'disband', groupId }, a).group, null)
  assert.deepEqual(run({ op: 'list' }), { groups: [] })
})

test('移除中间成员时子女归上级，删除负责人优先提直属下级，独立顶层可继任', t => {
  const { run, forget, events } = fixture(t)
  const owner = randomUUID(), a = randomUUID(), b = randomUUID(), c = randomUUID(), d = randomUUID()
  const { group: { id: groupId } } = run({ op: 'create', sid: owner, name: '管理', members: [
    { sid: d, role: '独立', parentSid: null }, { sid: a, role: '甲' }, { sid: b, role: '乙', parentSid: a }, { sid: c, role: '丙' }
  ] })
  run({ op: 'work', text: '未完成' }, a)
  const { group } = run({ op: 'remove', sid: a }, owner)
  assert.equal(find(group, b).parentSid, owner)
  assert.equal(run({ op: 'get' }, a).group, null)
  const after = forget(owner).group
  assert.equal(after.ownerSid, b)
  assert.equal(find(after, c).parentSid, b)
  assert.equal(find(after, d).parentSid, null)
  assert.equal(run({ op: 'history', groupId }).items[0].text, '未完成')
  forget(c)
  assert.equal(forget(b).group.ownerSid, d)
  assert.equal(forget(d).group, null)
  const count = events.length
  forget(d)
  assert.equal(events.length, count)
  assert.throws(() => run({ op: 'history', groupId }))
})

test('看板区分人工来源，负责人也不能冒充他人、改人工决定或越组读写', t => {
  const { run } = fixture(t)
  const owner = randomUUID(), a = randomUUID(), other = randomUUID()
  const groupId = run({ op: 'create', name: '本组', members: [{ sid: a, role: '协作' }] }, owner).group.id
  const foreign = run({ op: 'create', name: '外组' }, other).group.id
  const result = run({ op: 'note', kind: 'result', manual: true, text: '草稿' }, a).group.notes[0]
  assert.equal(result.manual, false)
  const decision = run({ op: 'note', groupId, kind: 'decision', sid: a, text: '保留旧版' }).group.notes[0]
  assert.equal(decision.manual, true)
  for (const p of [{ op: 'get', sid: other }, { op: 'list' }, { op: 'history', groupId: foreign },
    { op: 'work', sid: a, text: '冒写' }, { op: 'note', sid: a, kind: 'rule', text: '冒写' },
    { op: 'member', groupId: foreign, sid: other, role: '冒写' }, { op: 'deleteNote', id: result.id },
    { op: 'note', id: result.id, text: '冒改' }]) assert.throws(() => run(p, owner))
  for (const sid of [owner, a]) {
    assert.throws(() => run({ op: 'deleteNote', id: decision.id }, sid))
    assert.throws(() => run({ op: 'note', id: decision.id, text: '取消' }, sid))
  }
  run({ op: 'note', id: result.id, text: '终稿' }, a)
  run({ op: 'deleteNote', id: result.id }, a)
  const { items } = run({ op: 'history' }, owner)
  assert.deepEqual(items.map(n => [n.text, !!n.deleted]), [['终稿', true], ['草稿', false]])
  run({ op: 'remove', sid: a }, owner)
  assert.throws(() => run({ op: 'history', groupId }, a))
  const edited = run({ op: 'note', groupId, sid: owner, id: decision.id, text: '保留两版' }).group.notes[0]
  assert.equal(edited.sid, owner)
  assert.equal(edited.manual, true)
})

test('简报只在确认送达后推进，跨重启增量读取，过期确认不吞掉新任务，压缩后重取快照', t => {
  const { run, open, events } = fixture(t)
  const a = randomUUID(), b = randomUUID()
  const { group: { id: groupId } } = run({ op: 'create', name: '协作', role: '调度', members: [{ sid: b, role: '设计' }] }, a)
  run({ op: 'work', text: '我已开始' }, b)
  run({ op: 'work', text: '收集需求' }, a)
  run({ op: 'note', kind: 'decision', text: '使用甲版', groupId, sid: b })
  const first = open().run({ op: 'brief' }, b)
  for (const text of ['协作', '调度', '设计', '收集需求', '使用甲版']) assert.ok(first.text.includes(text))
  assert.doesNotMatch(first.text, /我已开始/)
  assert.deepEqual(run({ op: 'brief' }, b), first)
  run({ op: 'note', kind: 'rule', text: '注意留白' }, a)
  acknowledge(run, b, first)
  const second = open().run({ op: 'brief' }, b)
  assert.match(second.text, /注意留白/)
  assert.doesNotMatch(second.text, /使用甲版|收集需求/)
  acknowledge(run, b, second)
  acknowledge(run, b, first)
  run({ op: 'work', text: '收集需求' }, a)
  run({ op: 'member', sid: b, role: '设计' }, a)
  assert.equal(events.length, 5)
  assert.deepEqual(run({ op: 'brief' }, b), { text: '' })
  run({ op: 'work', text: '继续做图' }, b)
  assert.equal(run({ op: 'brief' }, b).text, '')
  run({ op: 'work', text: '需求收齐' }, a)
  acknowledge(run, b, { groupId, version: second.version + 100 })
  const next = run({ op: 'brief' }, b)
  assert.match(next.text, /需求收齐/)
  assert.doesNotMatch(next.text, /继续做图|收集需求|使用甲版/)
  acknowledge(run, b, next)
  const reset = run({ op: 'brief', reset: true }, b)
  assert.match(reset.text, /使用甲版/)
  assert.match(reset.text, /注意留白/)
  run({ op: 'remove', sid: b }, a)
  run({ op: 'add', sid: b, role: '复核' }, a)
  acknowledge(run, b, next)
  const rejoined = run({ op: 'brief' }, b)
  assert.match(rejoined.text, /复核/)
  assert.match(rejoined.text, /使用甲版/)
})

test('长看板保留人工决定与各类摘要，旧版按版本无重叠分页且不进入日常列表', t => {
  const { run } = fixture(t)
  const a = randomUUID(), b = randomUUID()
  const groupId = run({ op: 'create', name: '归档', members: [{ sid: b, role: '查看' }] }, a).group.id
  const decision = run({ op: 'note', groupId, kind: 'decision', text: '人工选定' }).group.notes[0]
  run({ op: 'note', groupId, kind: 'rule', text: '统一格式' })
  for (let i = 0; i < 9; ++i) run({ op: 'note', kind: 'rule', text: `近期约定${i} ${'乙'.repeat(200)}` }, a)
  run({ op: 'work', text: '准备交付' }, a)
  const versions = []
  for (let i = 0; i < 35; ++i) {
    const text = `成果编号${i} ${'甲'.repeat(450)}`
    versions.push(run({ op: 'note', kind: 'result', text }, a).group.version)
  }
  const { text } = run({ op: 'brief' }, b)
  assert.ok(text.length <= 1400)
  for (const part of ['人工选定', '统一格式', '准备交付', '成果编号34', 'history']) assert.ok(text.includes(part))
  const board = run({ op: 'list' }).groups[0].notes
  assert.ok(board.some(n => n.id === decision.id))
  assert.ok(!board.some(n => n.version === versions[0]))
  const first = run({ op: 'history' }, b)
  assert.ok(first.before)
  const second = run({ op: 'history', before: first.before }, b)
  assert.equal(second.before, undefined)
  const all = [...board.filter(n => n.kind === 'result'), ...first.items, ...second.items]
  assert.deepEqual(all.map(n => n.version), versions.reverse())
})

test('默认底色跳过人工已选的预设，轮换后优先复用已释放的底色', t => {
  const { run } = fixture(t)
  const create = color => run({ op: 'create', name: '配色', color }, randomUUID()).group
  const first = create('#26B59B')
  const second = create()
  const rest = Array.from({ length: 6 }, () => create().color)
  assert.equal(new Set([first.color.toLowerCase(), second.color, ...rest]).size, 8)
  assert.equal(create().color, first.color.toLowerCase())
  run({ op: 'disband', groupId: second.id })
  assert.equal(create().color, second.color)
})
