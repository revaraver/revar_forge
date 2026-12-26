'use strict';
const fs = require('node:fs/promises');
const {createHash} = require('node:crypto');
const {Worker, parentPort, workerData} = require('node:worker_threads');
const {publicText, messageTimestamp, bodySnippet} = require('./conversation-journal.cjs');
const {nearMatcher} = require('./near-match.mjs');

// Keep the terminal turn rule in sync with search-readers.publicMessage.
function isFinalAssistant({stopReason, content}) {
  return (stopReason === undefined || stopReason === 'stop' || stopReason === 'end_turn') &&
    !(Array.isArray(content) && content.some(block => block?.type === 'toolCall'));
}

// Keep only the branch links and public text. A later activeLeafId can select a
// previously abandoned branch, so a cached list of the last branch isn't enough.
function accept(tree, line) {
  let entry;
  try { entry = JSON.parse(line.charCodeAt(0) === 0xfeff ? line.slice(1) : line); }
  catch { return; } // A writer may not have completed the final line yet.
  if (!entry?.type || entry.type === 'title') return;
  if (!tree.header) {
    if (entry.type !== 'session' || entry.id !== tree.id) throw Error('会话标识已变化，请刷新列表');
    tree.header = true;
    return;
  }
  // A title/metadata line outside the event tree must not move a restored leaf.
  if (entry.id === undefined && !['message','custom_message','compaction','branch_summary','reset_boundary'].includes(entry.type)) return;
  const eid = entry.id ?? tree.nodes.size;
  const parent = Object.hasOwn(entry, 'parentId') ? tree.nodes.get(entry.parentId) : tree.last;
  const text = publicText(entry);
  const node = text ? {parent, eid, text, lower:text.toLowerCase(), role:entry.message.role,
    final:entry.message.role === 'user' || isFinalAssistant(entry.message), timestamp:messageTimestamp(entry)} : {parent};
  tree.nodes.set(eid, node);
  tree.last = node;
  tree.leaf = entry.activeLeafId === undefined ? eid : entry.activeLeafId;
  if (tree.leaf === eid) tree.fallback = node;
}

// OMP appends events, but can also replace the journal or rewrite its title or
// last turn. Check file identity and both edges before extending an old tree.
async function edges(handle, size) {
  const first = Math.min(4096, size), last = Math.min(32768, size - first);
  const bytes = Buffer.allocUnsafe(first + last);
  const head = await handle.read(bytes, 0, first, 0);
  const tail = last && await handle.read(bytes, first, last, size - last);
  if (head.bytesRead !== first || (last && tail.bytesRead !== last) || bytes.at(-1) !== 10) return;
  return createHash('sha256').update(bytes).digest('base64');
}

async function load({id, file, size, mtimeMs, ctimeMs}, tree, budget) {
  if (tree?.id === id && tree.size === size && tree.mtimeMs === mtimeMs && tree.ctimeMs === ctimeMs) return tree;
  const handle = await fs.open(file, 'r');
  try {
    const stat = await handle.stat();
    if (!stat.isFile() || !stat.size) return;
    const append = tree?.id === id && tree.dev === stat.dev && tree.ino === stat.ino &&
      tree.size < stat.size && tree.edges && await edges(handle, tree.size) === tree.edges;
    if (!append) tree = {id, nodes:new Map(), size:0};
    if (budget) {
      const bytes = stat.size - tree.size;
      if (bytes > budget.bytes) return;
      budget.bytes -= bytes;
    }
    const lines = handle.readLines({start:tree.size, end:stat.size - 1, autoClose:false, highWaterMark:1024 * 1024});
    for await (const line of lines) {
      // Never search or cache a prefix. A later event may have rewound the leaf.
      if (budget && performance.now() >= budget.deadline) return;
      accept(tree, line);
    }
    if (!tree.header) return;
    tree.edges = await edges(handle, stat.size);
    tree.size = stat.size;
    tree.dev = stat.dev;
    tree.ino = stat.ino;
    tree.mtimeMs = stat.mtimeMs;
    tree.ctimeMs = stat.ctimeMs;
    return tree;
  } finally { await handle.close(); }
}

function match(tree, query, finalOnly, budget) {
  let group;
  const leaf = tree.leaf === null ? null : tree.nodes.get(tree.leaf) || tree.fallback;
  for (let node = leaf; node; node = node.parent) {
    if (budget && (budget.nodes-- <= 0 || performance.now() >= budget.deadline)) break;
    if (!node.text || (finalOnly && !node.final)) continue;
    if (budget) {
      const cost = query.length * node.text.length;
      if (cost > budget.work) continue;
      budget.work -= cost;
      const hit = budget.matcher.find(node.text);
      if (!hit?.distance || (group && group.distance <= hit.distance) || (finalOnly && !node.text.trim())) continue;
      const {start, matchedText, distance} = hit;
      group = {id:tree.id, count:1, snippet:bodySnippet(node.text, start, matchedText.length),
        role:node.role, eid:node.eid, timestamp:node.timestamp, matchedText, distance};
      if (distance === 1) break;
      continue;
    }
    const pos = node.lower.indexOf(query);
    if (pos < 0 || (finalOnly && !node.text.trim())) continue;
    group ??= {id:tree.id, count:0, snippet:bodySnippet(node.text, pos, query.length),
      role:node.role, eid:node.eid, timestamp:node.timestamp};
    group.count++;
  }
  return group;
}

if (parentPort && workerData?.historyBody) {
  let cache = new Map();
  parentPort.on('message', async ({files, query, finalOnly, near}) => {
    const matcher = near && nearMatcher(query);
    if (near && !matcher) return parentPort.postMessage([]);
    // Cap journal decoding and alignment separately, including on warm trees.
    const budget = near && {matcher, deadline:performance.now() + 250, bytes:16 * 1024 * 1024, nodes:4096, work:6000000};
    const next = new Map(), groups = [];
    for (const record of files) {
      if (budget && (!budget.work || budget.nodes <= 0 || performance.now() >= budget.deadline)) break;
      try {
        const tree = await load(record, cache.get(record.file), budget);
        if (!tree) continue;
        next.set(record.file, tree);
        const group = match(tree, query, finalOnly, budget);
        if (group) groups.push(group);
      } catch (error) {
        if (!['ENOENT','EACCES','EPERM','EBUSY'].includes(error.code)) throw error;
      }
    }
    cache = next;
    parentPort.postMessage(groups);
  });
}

module.exports = function createBodySearch(records, storage) {
  // Different windows can search concurrently. Share identical in-flight
  // queries and serialize distinct requests through the single live worker.
  const exactQueries = {all:new Map(), final:new Map()};
  const nearQueries = {all:new Map(), final:new Map()};
  let worker, idle, queue = Promise.resolve();
  function live(files, query, finalOnly, near) {
    clearTimeout(idle);
    worker ??= new Worker(__filename, {workerData:{historyBody:true}});
    worker.ref();
    return new Promise((resolve, reject) => {
      function failed(error) { worker = undefined; reject(error); }
      worker.once('error', failed);
      worker.once('message', groups => {
        worker.off('error', failed);
        worker.unref();
        idle = setTimeout(() => { worker.terminate(); worker = undefined; }, 60000).unref();
        resolve(groups);
      });
      worker.postMessage({files, query, finalOnly, near});
    });
  }

  async function globalSearch(text, finalOnly, near) {
    if (!text) return {groups:[]};
    const entries = await records();
    const result = await storage?.searchBody?.({text, ...(finalOnly && {finalOnly}), ...(near && {near})});
    const indexed = new Map(result?.groups.map(group => [group.id, group]));
    const missing = [];
    for (const r of entries) {
      const {id, file, updated:mtimeMs} = r.row;
      const stat = {size:r.size, mtimeMs, ctimeMs:r.changed};
      if (result && result.ready !== false && (storage.current?.(r) || storage.record?.(file, stat)?.row.id === id)) continue;
      // A rewind can remove every SQL hit. Replace this group even on a miss.
      indexed.delete(id);
      if (!near || missing.length < 64) missing.push({id, file, ...stat});
    }
    if (missing.length) {
      const query = near ? text : text.toLowerCase();
      for (const group of await live(missing, query, finalOnly, near)) indexed.set(group.id, group);
    }
    const groups = [];
    for (const {row} of entries) {
      const group = indexed.get(row.id);
      if (group) groups.push(group);
    }
    return {groups};
  }

  return async function searchBody(request) {
    if (request.id != null) return storage?.searchBody ? storage.searchBody(request) :
      {hits:[], indexedBytes:0, lastEid:null, ready:false};
    const {text, finalOnly = false, near = false} = request;
    const queries = near ? nearQueries : exactQueries;
    const pending = finalOnly ? queries.final : queries.all;
    if (pending.has(text)) return pending.get(text);
    const result = queue.then(() => globalSearch(text, finalOnly, near));
    pending.set(text, result);
    const done = () => pending.delete(text);
    queue = result.then(done, done);
    return result;
  };
};
module.exports.isFinalAssistant = isFinalAssistant;
