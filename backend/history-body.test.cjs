'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const history = require('./history.cjs');

async function fixture(t) {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'forge-history-body-'));
  t.after(() => fs.rm(root, {recursive:true, force:true}));
  t.mock.property(process, 'env', {...process.env, FORGE_CONFIG_ROOT:root, FORGE_SQL_PRIMARY:'0'});
  const bucket = path.join(root, 'agent', 'sessions', 'project');
  await fs.mkdir(bucket, {recursive:true});
  return id => path.join(bucket, id + '.jsonl');
}
const lines = (...events) => events.map(event => JSON.stringify(event)).join('\n') + '\n';
const header = (id, extra) => ({type:'session', version:3, cwd:os.tmpdir(), id, ...extra});
const message = (id, parentId, role, content, timestamp) =>
  ({type:'message', id, parentId, message:{role, content, timestamp}});

test('single-session lookup preserves the byte window and distinguishes missing storage from a miss', async t => {
  await fixture(t);
  const request = {id:'a', text:' A ', fromByte:3, toByte:21};
  const result = {hits:[{eid:'e',count:2}], indexedBytes:21, lastEid:'e', ready:true};
  const storage = {searchBody(options) { assert.deepEqual(options, request); return result; }};
  assert.deepEqual(await history({storage}).searchBody(request), result);
  assert.deepEqual(await history({}).searchBody(request), {hits:[],indexedBytes:0,lastEid:null,ready:false});
});

test('live search counts public messages on the selected leaf, including after append, rewind and replacement', async t => {
  const file = (await fixture(t))('a');
  const root = message('u', null, 'user', 'Key key', 10);
  await fs.writeFile(file, lines(header('a', {title:'secret'}), root,
    message('t','u','toolResult','secret'.repeat(12000)),
    {...message('h','t','user','secret',14), hidden:true},
    {...message('p','h','assistant','secret'), private:true},
    {...message('c','p','user','secret'), message:{role:'user', attribution:'agent', content:'secret'}},
    message('a','c','assistant',[
      {type:'text', text:'KEY'}, {type:'text', hidden:true, text:'secret'},
      {type:'thinking', thinking:'secret'}, {type:'toolCall', arguments:{q:'secret'}}
    ],20)));
  const {searchBody} = history({});
  const search = text => searchBody({text});
  assert.deepEqual(await search('secret'), {groups:[]});
  assert.deepEqual(await search('Key'), {groups:[{id:'a',count:2,snippet:'KEY',role:'assistant',eid:'a',timestamp:20}]});
  await fs.appendFile(file, lines(message('b','u','assistant','new Key key',30)));
  assert.deepEqual(await search('key'), {groups:[{id:'a',count:2,snippet:'new Key key',role:'assistant',eid:'b',timestamp:30}]});
  await fs.appendFile(file, lines({type:'custom',id:'x',parentId:'b',activeLeafId:'a'}, {type:'title_change',title:'new'}));
  assert.deepEqual(await search('new'), {groups:[]});
  assert.equal((await search('key')).groups[0].eid, 'a');
  await fs.appendFile(file, lines({type:'custom',id:'y',parentId:'x',activeLeafId:null}));
  assert.deepEqual(await search('key'), {groups:[]});
  await fs.writeFile(file, lines(header('a'), message('r',null,'assistant','其他内容',40)));
  assert.deepEqual(await search('内容'), {groups:[{id:'a',count:1,snippet:'其他内容',role:'assistant',eid:'r',timestamp:40}]});
});

test('finalOnly shares the live tree but isolates pending searches and ignores newer partial replies', async t => {
  const file = (await fixture(t))('live');
  const reply = (id, parentId, content, stopReason, timestamp) =>
    ({type:'message', id, parentId, message:{role:'assistant', content, stopReason, timestamp}});
  await fs.writeFile(file, lines(header('live'), message('u', null, 'user', 'key', 1),
    reply('a', 'u', 'Key', undefined, 2), reply('b', 'a', 'KEY完成', 'end_turn', 3),
    reply('c', 'b', 'key半截', 'length', 4),
    reply('d', 'c', [{type:'text', text:'key调用'}, {type:'toolCall'}], 'stop', 5),
    message('e', 'd', 'toolResult', 'key结果', 6)));
  const sent = [];
  const {searchBody} = history({storage:{primary:true, catalog:() => [], searchBody(query) {
    sent.push(query);
    return {groups:[], ready:true};
  }}});
  const query = {text:'key', finalOnly:true};
  const [all, final, again] = await Promise.all([searchBody({text:'key'}), searchBody(query), searchBody(query)]);
  assert.deepEqual(sent, [{text:'key'}, query]);
  assert.deepEqual(all.groups, [{id:'live', count:5, snippet:'key调用', role:'assistant', eid:'d', timestamp:5}]);
  assert.deepEqual(final.groups, [{id:'live', count:3, snippet:'KEY完成', role:'assistant', eid:'b', timestamp:3}]);
  assert.deepEqual(again, final);
  assert.deepEqual(await searchBody({text:'半截', finalOnly:true}), {groups:[]});
  await fs.appendFile(file, lines(reply('f', 'e', 'key完成', 'stop', 7), reply('g', 'f', 'key中断', 'error', 8)));
  assert.deepEqual((await searchBody(query)).groups,
    [{id:'live', count:4, snippet:'key完成', role:'assistant', eid:'f', timestamp:7}]);
  assert.equal((await searchBody({text:'key'})).groups[0].eid, 'g');
});

test('near searches isolate pending modes, keep the best live span and invalidate stale hits after rewind', async t => {
  const file = (await fixture(t))('live');
  const text = 'Lighthouse', near = {text, near:true}, final = {...near, finalOnly:true};
  const prefix = '前'.repeat(70) + '𠮷', matchedText = 'LiGHTXouse';
  const partial = message('p', 'b', 'assistant', prefix + matchedText, 3);
  partial.message.stopReason = 'aborted';
  await fs.writeFile(file, lines(header('live'), message('u', null, 'user', text, 1),
    message('b', 'u', 'assistant', 'LigXthouYe', 2), partial,
    message('n', 'p', 'user', 'LigXthouYe', 4),
    {...message('h', 'n', 'user', matchedText, 5), hidden:true}));
  const sent = [];
  const {searchBody} = history({storage:{primary:true, catalog:() => [], searchBody(query) {
    sent.push(query);
    return {ready:true, groups:[{id:'live', eid:'stale'}]};
  }}});
  const [exact, all, completed, again] = await Promise.all([
    searchBody({text}), searchBody(near), searchBody(final), searchBody(near)
  ]);
  assert.deepEqual(sent, [{text}, near, final]);
  assert.deepEqual(exact.groups, [{id:'live', count:1, snippet:text, role:'user', eid:'u', timestamp:1}]);
  assert.deepEqual(all.groups, [{id:'live', count:1, snippet:prefix.slice(-64) + matchedText,
    role:'assistant', eid:'p', timestamp:3, matchedText, distance:1}]);
  assert.deepEqual(again, all);
  assert.deepEqual(completed.groups, [{id:'live', count:1, snippet:'LigXthouYe',
    role:'user', eid:'n', timestamp:4, matchedText:'LigXthouYe', distance:2}]);
  assert.deepEqual(await searchBody({text:'Lig', near:true}), {groups:[]});
  await fs.appendFile(file, lines({type:'model_usage', id:'r', parentId:'h', activeLeafId:'u'}));
  assert.deepEqual(await searchBody(near), {groups:[]});
  await fs.appendFile(file, lines({type:'model_usage', id:'s', parentId:'r', activeLeafId:'p'}));
  assert.deepEqual(await searchBody(near), all);
  await fs.appendFile(file, lines({type:'model_usage', id:'z', parentId:'s', activeLeafId:null}));
  assert.deepEqual(await searchBody(near), {groups:[]});
});

test('SQL hits follow latest records only, including archived and checked-out rows, and never survive a live miss', async t => {
  const file = await fixture(t);
  const archived = {row:{file:file('archive'),id:'archive',updated:1}};
  for (const id of ['old','live','checked']) {
    await fs.writeFile(file(id), lines(header(id, id === 'live' ? {continuationOf:'old'} : {}),
      message('e',null,'user',id === 'live' ? 'current' : 'original', id === 'live' ? 30 : 10)));
  }
  const stat = await fs.stat(file('checked'));
  const checked = await history.sample(file('checked'), stat);
  const group = id => ({id,count:1,snippet:'original',role:'user',eid:'e',timestamp:10});
  const storage = {
    primary:true, catalog:() => [archived, checked], current:r => r === archived,
    record:(name, s) => name === checked.row.file && s.size === stat.size && s.ctimeMs === stat.ctimeMs &&
      s.mtimeMs === stat.mtimeMs ? checked : undefined,
    searchBody:({text}) => ({ready:true,groups:text === 'original' ? ['archive','checked','old','live','deleted'].map(group) : []})
  };
  const {searchBody} = history({storage});
  assert.deepEqual(await searchBody({text:'original'}), {groups:[group('checked'),group('archive')]});
  assert.deepEqual(await searchBody({text:'current'}), {groups:[{id:'live',count:1,snippet:'current',role:'user',eid:'e',timestamp:30}]});
  await fs.appendFile(file('checked'), lines(message('new',null,'user','updated',50)));
  assert.deepEqual(await searchBody({text:'original'}), {groups:[group('archive')]});
});

test('concurrent windows receive distinct live results and share identical pending SQL searches', async t => {
  const file = await fixture(t);
  await fs.writeFile(file('window'), lines(header('window'), message('a', null, 'user', 'first'),
    message('b', 'a', 'assistant', 'second'), message('c', 'b', 'user', 'third')));
  const started = Promise.withResolvers(), release = Promise.withResolvers();
  const sent = [];
  const {searchBody} = history({storage:{primary:true, catalog:() => [], async searchBody({text}) {
    sent.push(text);
    started.resolve();
    await release.promise;
    return {groups:[],ready:true};
  }}});
  const first = searchBody({text:'first'});
  await started.promise;
  const middle = searchBody({text:'second'}), last = searchBody({text:'third'});
  const again = searchBody({text:'second'});
  release.resolve();
  const results = await Promise.all([first, middle, last, again]);
  assert.deepEqual(results.map(result => result.groups[0]?.eid), ['a','b','c','b']);
  assert.deepEqual(sent, ['first','second','third']);
});
