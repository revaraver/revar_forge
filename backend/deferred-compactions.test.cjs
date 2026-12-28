'use strict'
const test = require('node:test')
const assert = require('node:assert/strict')
const { buildSync } = require('esbuild')

const bundle = buildSync({
  entryPoints: [require.resolve('../src/Compactions.jsx')],
  platform: 'node', format: 'cjs', bundle: true, write: false,
  loader: { '.css': 'empty', '.png': 'dataurl' }, external: ['react', 'lucide-react']
})
const loaded = { exports: {} }
new Function('module', 'exports', 'require', bundle.outputFiles[0].text)(loaded, loaded.exports, require)
const { restored } = loaded.exports
const message = timestamp => ({ role:'assistant', timestamp })
const marker = (id,timestamp,summary=id) => ({ role:'compactionSummary', id, timestamp, summary })
const done = (id,ended,summary=id) => ({ id, status:'done', ended, summary })
const locations = (...args) => restored(...args).map(r => [r.id,r.at])

test('占位消息参与定位，标记优先于锚点，锚点优先于时间，回填不改变位置', () => {
  const messages = [1000,2000,3000,4000,5000].map(t => ({...message(t),hidden:true,deferred:true}))
  messages.splice(4,0,marker('b',4500))
  const rows = [
    {...done('event-a',2600,'a'),anchor:1000,at:0},
    {...done('event-b',4600,'b'),anchor:3000,at:1,snapshot:true,tokensAfter:99}
  ]
  const native = [done('native-a',2500,'a'),{...done('native-b',4500,'b'),tokensAfter:75}]
  for (const history of [messages,messages.map(m => m.deferred ? message(m.timestamp) : m)]) {
    const records = restored(history,rows,native)
    assert.deepEqual(records.map(r => [r.id,r.at]),[['event-a',1],['event-b',4]])
    assert.equal(records[1].tokensAfter,75)
    assert.equal(records[1].snapshot,false)
    assert.equal(records[1].ended,4600)
  }
})

test('无标记时按开始或完成时间分散插入，保留原生、合并及单独事件', () => {
  const messages = [1000,5000,9000,13000].map(t => message(new Date(t).toISOString()))
  const rows = [
    {...done('event',9500,'middle'),started:8000,anchor:42,at:0},
    {id:'failed',status:'failed',started:11000,at:1},
    {...done('tail',14000),at:1}
  ]
  const native = [done('native-a',2000),done('native-b',9400,'middle')]
  assert.deepEqual(locations(messages,rows,native),[['native-a',1],['event',2],['failed',3],['tail',4]])
})

test('重建上下文只保留真实顶部标记和可定位记录，旧计数不能伪造位置', () => {
  const messages = [marker('latest',30000),message(20000),message(25000)]
  const rows = [
    {...done('old',5100,'old'),anchor:4000,at:1},
    {...done('missing'),at:0},
    {...done('kept',23000),anchor:20000,at:0}
  ]
  const native = [{...done('native-unknown'),at:0},done('native-old',5000,'old'),done('native-lost',10000),done('native-latest',30000,'latest')]
  assert.deepEqual(locations(messages,rows,native),[['native-latest',0],['kept',2]])
  assert.deepEqual(locations([],rows,native),[])
  assert.deepEqual(locations([message(undefined)],[{id:'active',status:'running',at:0}],native),[['active',1]])
})

test('重复摘要和乱序事件一对一匹配，旧记录不抢占新事件，重复快照只显示一次', () => {
  const messages = [message(1000),marker('one',2000,'same'),message(2200),marker('two',2400,'same')]
  const native = [done('native-old',100,'same'),done('native-one',2000,'same'),done('native-two',2400,'same')]
  const rows = [done('second',2450,'same'),done('first',2050,'same'),done('second',2450,'same')]
  assert.deepEqual(locations(messages,rows,[...native,native[2]]),[['first',1],['second',3]])
  assert.deepEqual(locations([marker(undefined,undefined,'same')],[],native),[['native-two',0]])
})

test('原生 ID 可匹配缺少摘要和时间的标记，缺少 ID 时仍能按摘要合并', () => {
  const messages = [message(1000),{role:'compactionSummary',id:'a'},message(4000),marker(undefined,8000,'b')]
  const native = [done('native-a',5000,'a'),done('native-b',8000,'b')]
  assert.deepEqual(locations(messages,[],native),[['native-a',1],['native-b',3]])
})

test('重复标记只保留一个入口，混合时间格式仍按锚点和时间定位', () => {
  const iso = t => new Date(t).toISOString()
  const messages = [marker('same',1000),message(2000),marker('same',1000),message(iso(3000)),message(6000)]
  const rows = [{...done('anchored',7000),anchor:3000,at:0}]
  const native = [{...done('native-time',iso(8000)),at:0}]
  assert.deepEqual(locations(messages,rows,native),[['native-same',2],['anchored',4],['native-time',5]])
})
