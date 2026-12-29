'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const {Readable} = require('node:stream');
const history = require('./history.cjs');
const readerPath = require.resolve('./sql-history-reader.cjs');
const reader = require(readerPath);

async function fixture(t) {
  const data = await fs.mkdtemp(path.join(os.tmpdir(), 'forge-primary-history-'));
  const agent = path.join(data, 'agent');
  const sessions = path.join(data, 'runtime', 'sessions');
  const cwd = path.join(data, 'shared');
  t.after(() => fs.rm(data, {recursive:true, force:true}));
  t.mock.method(require('./engine.cjs'), 'paths', () => ({agent, sessions}));
  t.mock.property(process, 'env', {...process.env, FORGE_SQL_PRIMARY:'1', FORGE_DATA:data});
  function record(id, bucket = 'project') {
    const file = path.join(sessions, bucket, id + '.jsonl');
    return {row:{id, file, cwd, title:'SQL ' + id, updated:Date.now() + 60000}, queries:new Map(), turn:0};
  }
  return {data, agent, sessions, cwd, record};
}

test('SQL-only history waits for readiness and refreshes the catalog without a sessions directory', async t => {
  const {record, data} = await fixture(t);
  const a = record('a'), b = record('b'), frozen = record('old');
  frozen.row.file = path.join(data, 'agent', 'sessions', 'project', 'old.jsonl');
  const ready = Promise.withResolvers();
  let catalog;
  const storage = {primary:true, ready:ready.promise, catalog:() => catalog};
  const api = history({storage});
  const pending = api.projectRows();
  await new Promise(resolve => setImmediate(resolve));
  catalog = [a, frozen];
  ready.resolve();
  assert.deepEqual(await pending, [a.row]);
  catalog = [b];
  assert.deepEqual(await api.projectRows(), [b.row]);
  assert.deepEqual(await api.search({text:'sql b'}), ['b']);
});

test('active journals override newer SQL rows by session ID, including after a bucket change', async t => {
  const {sessions, cwd, record} = await fixture(t);
  const a = record('a'), b = record('b'), c = record('c');
  const storage = {primary:true, ready:Promise.resolve(), catalog:() => [a,b,c]};
  const index = history.createProjectIndex(sessions, undefined, storage);
  const moved = record('b', 'new').row.file;
  for (const [id,file] of [['a',a.row.file], ['b',moved]]) {
    await fs.mkdir(path.dirname(file), {recursive:true});
    await fs.writeFile(file, JSON.stringify({type:'session', id, cwd, title:'active ' + id}));
  }
  const rows = (await index.projectRows()).sort((x,y) => x.id.localeCompare(y.id));
  assert.deepEqual(rows.map(r => r.title), ['active a','active b','SQL c']);
  assert.equal(rows[1].file, moved);
  await fs.unlink(moved);
  assert.deepEqual((await index.projectRows()).find(r => r.id === 'b'), b.row);
});

test('消息排序跨越长工具尾部，切换和清空分支不继承旧时间', async t => {
  const {sessions,cwd,record} = await fixture(t);
  const index = history.createProjectIndex(sessions);
  const rows = async () => (await index.projectRows()).map(r => [r.id,r.lastPrompt,r.messageAt]);
  const line = value => JSON.stringify(value) + '\n';
  const header = id => line({type:'session',id,cwd,timestamp:'1970-01-01T00:00:00.001Z'});
  const prompt = (id,timestamp) => line({type:'message',id,parentId:null,message:{role:'user',content:'问题',timestamp}});
  const a = record('a').row.file, b = record('b').row.file;
  await fs.mkdir(path.dirname(a),{recursive:true});
  await fs.writeFile(a,header('a') + prompt('q',100) + line({type:'message',id:'a',parentId:'q',timestamp:'1970-01-01T00:00:00.300Z',
    message:{role:'assistant',content:'最终回复',stopReason:'stop'}}));
  await fs.writeFile(b,header('b') + prompt('other',200));
  await fs.utimes(b,100,2000000000);
  assert.deepEqual(await rows(),[['a',100,300],['b',200,200]]);
  await fs.appendFile(a,line({type:'message',id:'tool',parentId:'a',message:{role:'toolResult',timestamp:500,content:'长输出'.repeat(22000)}}));
  assert.deepEqual(await rows(),[['a',100,300],['b',200,200]]);
  await fs.appendFile(a,line({type:'model_usage',id:'late',parentId:'tool',activeLeafId:'q'}) + line({type:'title_change',title:'新名'}));
  assert.deepEqual(await rows(),[['b',200,200],['a',100,100]]);
  await fs.appendFile(a,line({type:'model_usage',id:'clear',parentId:'late',activeLeafId:null}));
  assert.deepEqual(await rows(),[['b',200,200],['a',0,0]]);
});

test('move waits for checkout and checkpoints the new location before refreshing history', async t => {
  const {data, record} = await fixture(t);
  const source = record('a'), destination = record('a', 'new');
  destination.row.cwd = await fs.realpath(data);
  let catalog = [source];
  const steps = [];
  const storage = {
    primary:true, ready:Promise.resolve(), catalog:() => catalog,
    async checkout(id) {
      assert.equal(id, source.row.id);
      await fs.mkdir(path.dirname(source.row.file), {recursive:true});
      await fs.writeFile(source.row.file, JSON.stringify({type:'session', ...source.row}));
      steps.push('checkout');
    },
    async checkpoint(full) {
      assert.equal(full, true);
      await fs.unlink(destination.row.file);
      catalog = [destination];
      steps.push('checkpoint');
    }
  };
  // Load a private copy with the CLI boundary stubbed, including its completion report.
  const execFile = () => {};
  t.mock.property(require('node:child_process'), 'execFile', execFile);
  execFile[require('node:util').promisify.custom] = (_exe, args, options) => {
    if (args[0] === 'session') return Promise.resolve({stdout:'{"held":[],"unknown":[]}'});
    const launch = (async () => {
      assert.deepEqual(steps, ['checkout']);
      await fs.mkdir(path.dirname(destination.row.file), {recursive:true});
      await fs.rename(source.row.file, destination.row.file);
      steps.push('move');
      await fs.writeFile(path.join(options.cwd,'result.json'), '{}');
    })();
    launch.child = {stdout:Readable.from([])};
    return launch;
  };
  const key = require.resolve('./history.cjs'), original = require.cache[key];
  delete require.cache[key];
  let api;
  try { api = require(key)({storage, call:async () => []}); }
  finally { require.cache[key] = original; }
  const result = await api.move({sid:'a', to:data});
  assert.deepEqual(steps, ['checkout','move','checkpoint']);
  assert.deepEqual(result, {cwd:destination.row.cwd, file:destination.row.file});
});

test('transcript accepts only archived paths within the current sessions root', async t => {
  const {record, agent} = await fixture(t);
  const {file} = record('a').row;
  const stat = t.mock.fn(f => f === file ? {size:100} : undefined);
  t.mock.property(require.cache[readerPath], 'exports', {...reader, sqlJournalStat:stat});
  t.mock.method(require.cache[readerPath].exports, 'withHistoryFile', async (f, legacy, consume) => {
    assert.equal(f, file);
    assert.equal(legacy, undefined);
    const journal = [{type:'session', id:'a'}, {type:'message', message:{role:'user', content:'hello'}}];
    return consume({createReadStream:() => Readable.from([journal.map(e => JSON.stringify(e)).join('\n')])});
  });
  const api = history({});
  assert.deepEqual(await api.transcript({file}), [{role:'user', content:'hello'}]);
  await assert.rejects(api.transcript({file:record('missing').row.file}), {code:'ENOENT'});
  await assert.rejects(api.transcript({file:path.join(agent,'sessions','project','a.jsonl')}), /只能读取/);
  process.env.FORGE_SQL_PRIMARY = '0';
  await assert.rejects(api.transcript({file}), {code:'ENOENT'});
  assert.equal(stat.mock.callCount(), 2);
});

test('primary images prefer runtime then SQL and never use frozen agent blobs', async t => {
  const {data, agent} = await fixture(t);
  const hashes = ['a','b','c'].map(c => c.repeat(64));
  const runtime = path.join(data,'runtime','blobs');
  await fs.mkdir(runtime, {recursive:true});
  await fs.mkdir(path.join(agent,'blobs'), {recursive:true});
  await fs.writeFile(path.join(runtime,hashes[0]), 'disk');
  await fs.writeFile(path.join(agent,'blobs',hashes[2]), 'agent');
  const blob = t.mock.fn(async hash => hash === hashes[1] ? Buffer.from('sql') : undefined);
  t.mock.property(require.cache[readerPath], 'exports', {...reader, sqlBlob:blob});
  const image = hash => ({type:'image',data:'blob:sha256:' + hash});
  const content = hashes.map(image);
  await history.hydrateImages([{content}]);
  assert.deepEqual(content.map(b => b.data), ['ZGlzaw==','c3Fs',undefined]);
  assert.equal(content[2].type, 'text');
  for (const legacy of [agent,undefined]) {
    if (!legacy) process.env.FORGE_SQL_PRIMARY = '0';
    const block = image(hashes[2]);
    await history.hydrateImages([{content:[block]}], legacy);
    assert.equal(block.data, 'YWdlbnQ=');
  }
  assert.equal(blob.mock.callCount(), 2);
  await assert.rejects(history.readImageBlob('../' + hashes[0]), /无效的图片引用/);
  await assert.rejects(history.readImageBlob([hashes[0]]), /无效的图片引用/);
});
