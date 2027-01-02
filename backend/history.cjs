'use strict';
const fs = require('node:fs/promises');
const path = require('node:path');
const os = require('node:os');
const { execFile } = require('node:child_process');
const { promisify } = require('node:util');
const { createInterface } = require('node:readline');
const { Worker, parentPort, workerData } = require('node:worker_threads');
const { createHash } = require('node:crypto');
const { scan: scanClock } = require('./prompt-times.cjs');
const { messageTimes } = require('./message-clock.mjs');
const run = promisify(execFile);
const prefix = 4096, tail = 32768;

async function parallel(items, limit, action) {
  let next = 0;
  await Promise.all(Array.from({length: Math.min(limit, items.length)}, async () => {
    while (next < items.length) {
      const index = next++;
      await action(items[index], index);
    }
  }));
}

function parse(line) {
  if (line?.charCodeAt(0) === 0xfeff) line = line.slice(1);
  try { return JSON.parse(line); } catch { return null; } // Includes a writer's incomplete final line.
}

function snippet(text, length = 180) {
  return typeof text === 'string' ? text.replace(/[\x00-\x1f\x7f\s]+/g, ' ').trim().slice(0, length) : '';
}

function messageText(m) {
  if (typeof m.content === 'string') return m.content;
  if (Array.isArray(m.content)) return m.content.filter(b => b?.type === 'text').map(b => b.text).join('\n');
  return m.summary || m.output || m.text || '';
}

// Legacy files are never opened by OMP. Check the resolved path and the opened
// descriptor on every read, including worker scans and later pages of an index.
async function openHistoryFile(file, legacyAgent, expected) {
  if (!legacyAgent) return fs.open(file, 'r');
  const relative = path.relative(legacyAgent, file);
  const parts = relative.split(path.sep);
  const journal = parts[0] === 'sessions' && parts.length === 3 && file.endsWith('.jsonl');
  const blob = parts[0] === 'blobs' && parts.length === 2 && /^[a-f0-9]{64}$/.test(parts[1]);
  const stat = await fs.lstat(file);
  if ((!journal && !blob) || !stat.isFile() || path.relative(file, await fs.realpath(file))) {
    throw Error('旧历史文件位置无效或包含符号链接');
  }
  const handle = await fs.open(file, 'r');
  try {
    const opened = await handle.stat();
    if (opened.dev !== stat.dev || opened.ino !== stat.ino || (expected &&
        ['dev','ino','size','mtimeMs','ctimeMs'].some(k => opened[k] !== expected[k]))) {
      throw Error('历史文件已变化，请刷新会话');
    }
    return handle;
  } catch (error) { await handle.close(); throw error; }
}

// A rewrite can keep the same event IDs. Check the old header and tail before
// using the cached branch as the parent of newly appended messages.
function edges(head, end) {
  return createHash('sha256').update(head).update(end).digest('base64');
}

async function sample(file, stat, legacyAgent, previous) {
  const handle = await openHistoryFile(file, legacyAgent, stat);
  try {
    const size = stat.size;
    const bytes = Buffer.allocUnsafe(Math.min(size, prefix + tail));
    const split = size > bytes.length;
    const head = await handle.read(bytes, 0, split ? prefix : bytes.length, 0);
    if (head.bytesRead !== (split ? prefix : bytes.length)) return;
    const lines = bytes.toString('utf8', 0, head.bytesRead).split('\n');
    if (split) lines.pop();
    const first = parse(lines[0]);
    let header = first?.type === 'title' ? parse(lines[1]) : first;
    if (!header && split) {
      // Long headers can contain many previous session locations or workspace roots.
      for await (const line of handle.readLines({start: 0, autoClose: false})) {
        const entry = parse(line);
        if (entry?.type !== 'title') { header = entry; break; }
      }
    }
    if (header?.type !== 'session' || typeof header.id !== 'string' || !header.id ||
        typeof header.cwd !== 'string' || !header.cwd) return;
    if (split) {
      const {bytesRead} = await handle.read(bytes, prefix, tail, size - tail);
      if (bytesRead !== tail) return;
      const end = bytes.toString('utf8', prefix, prefix + bytesRead);
      lines.push(...end.slice(end.indexOf('\n') + 1).split('\n'));
    }
    let prompt, preview, turn = 0, summary, rename, model, stopReason;
    for (const line of lines) {
      const entry = parse(line);
      if (entry?.type === 'title_change') rename = entry.title;
      if (entry?.type === 'compaction') summary = entry.shortSummary;
      if (entry?.type !== 'message' || !entry.message) continue;
      const m = entry.message;
      if (m.role !== 'user' && m.role !== 'assistant') continue;
      const text = snippet(messageText(m));
      if (m.role === 'user' && !prompt) prompt = text;
      if (m.role === 'assistant' && m.model !== '<synthetic>') model = m.model || model;
      stopReason = m.stopReason;
      if (text) preview = text;
      turn = Date.parse(entry.timestamp) || Number(m.timestamp) || turn;
    }
    const {id, cwd, parentSession, branchOf, continuationOf} = header;
    const end = split ? bytes.subarray(prefix) : bytes;
    let clock, prior;
    if (previous?.row.id !== id) previous = undefined;
    if (previous) {
      if (previous.size === size && previous.row.updated === stat.mtimeMs && previous.changed === stat.ctimeMs) {
        clock = previous.clock;
      } else if (previous.clock?.edge && previous.size < size) {
        const n = Math.min(prefix, previous.size), offset = previous.size - n;
        let old;
        const base = size - end.length;
        if (offset >= base) old = end.subarray(offset - base, previous.size - base);
        else {
          const buf = Buffer.allocUnsafe(n);
          if ((await handle.read(buf, 0, n, offset)).bytesRead === n) old = buf;
        }
        if (old && edges(bytes.subarray(0,n), old) === previous.clock.edge) prior = previous.clock;
      }
    }
    if (!clock) {
      clock = await scanClock(handle, size, end, prior);
      if (!clock) return;
      if (clock.leaf && bytes.at(-1) === 10) {
        clock.size = size;
        clock.edge = edges(bytes.subarray(0,prefix), end.subarray(-prefix));
      }
    }
    const title = snippet((first?.type === 'title' && first.title) || rename || header.title ||
      (legacyAgent ? summary || prompt || preview : '新对话'), 120);
    const reference = branchOf || parentSession;
    const parent = typeof reference === 'string' ? (path.basename(reference).match(/_([0-9a-f-]{36})\.jsonl$/i)?.[1] || reference) : reference?.sessionId;
    return {
      row: {id, cwd, file, source: 'omp', title: title || '未命名会话', preview,
        parent: typeof parent === 'string' ? parent : undefined, updated: stat.mtimeMs, ...messageTimes(clock),
        created: (typeof header.timestamp === 'number' ? header.timestamp : Date.parse(header.timestamp)) || previous?.row.created || stat.birthtimeMs,
        size, model, stopReason, forkTrigger:header.forkTrigger},
      clock, turn, continuationOf, size, changed: stat.ctimeMs, queries: new Map()
    };
  } finally { await handle.close(); }
}

// A lease handoff can leave a chain of files. Only explicit continuation links
// within the bucket participate. Ordinary forks must remain independently usable.
function latest(records, shared) {
  const siblings = new Map();
  for (const entry of records) {
    const {file, id} = entry.row;
    const dir = path.dirname(file);
    if (!siblings.has(dir)) siblings.set(dir, new Map());
    const bucket = siblings.get(dir);
    bucket.set(id, entry);
    bucket.set(path.basename(file), entry);
  }
  const groups = new Map();
  for (const entry of records) {
    const bucket = siblings.get(path.dirname(entry.row.file));
    let node = entry;
    const seen = new Set();
    while (node.continuationOf && !seen.has(node)) {
      seen.add(node);
      const ref = node.continuationOf;
      const key = typeof ref === 'string' ? path.basename(ref) : ref.sessionId || ref.id;
      if (!bucket.has(key)) break;
      node = bucket.get(key);
    }
    const other = groups.get(node);
    if (other && shared) { shared.add(other.row.id); shared.add(entry.row.id); }
    const delta = other && (entry.turn || entry.row.updated) - (other.turn || other.row.updated);
    if (!other || delta > 0 || (!delta && entry.row.updated > other.row.updated)) groups.set(node, entry);
  }
  const byId = new Map();
  for (const record of groups.values()) {
    const old = byId.get(record.row.id);
    if (old && shared) shared.add(record.row.id);
    if (!old || old.row.updated < record.row.updated) byId.set(record.row.id, record);
  }
  return [...byId.values()].sort((a,b) => (b.row.messageAt || b.row.created || 0) - (a.row.messageAt || a.row.created || 0));
}

function asMessage(entry) {
  const timestamp = Date.parse(entry.timestamp);
  switch (entry.type) {
    case 'message': {
      const m = entry.message;
      if (!m?.role) return;
      if (m.role === 'hookMessage') m.role = 'custom';
      if (m.timestamp == null && timestamp) m.timestamp = timestamp;
      return m;
    }
    case 'custom_message':
      if (entry.display !== false) return {role:'custom', customType:entry.customType,
        content:entry.content, attribution:entry.attribution, details:entry.details, timestamp};
      break;
    case 'branch_summary':
    case 'compaction':
      return entry.type === 'compaction' ? {...entry,role:'compactionSummary',timestamp} :
        {role:'branchSummary',summary:entry.summary,timestamp};
  }
}

// Entries without visible content still link the active leaf to its ancestors.
// v1 files lack IDs and form a linear sequence. Never load a journal as a writer.
async function branch(file, project, legacyAgent) {
  const {withHistoryFile}=require('./sql-history-reader.cjs');
  return withHistoryFile(file,legacyAgent && {agent:legacyAgent},handle=>readBranch(handle,project));
}
async function readBranch(handle, project) {
  const nodes = new Map();
  const intents = new Map();
  let leaf, header, last, fallback;
  const lines=createInterface({input:handle.createReadStream({autoClose:false}),crlfDelay:Infinity});
  try {
    for await (const line of lines) {
      const entry = parse(line);
      if (!entry?.type || entry.type === 'title') continue;
      if (!header) {
        if (entry.type !== 'session' || typeof entry.id !== 'string') throw Error('无法识别 OMP 会话文件');
        header = entry;
        continue;
      }
      if (entry.type === 'custom' && entry.customType === 'tool_execution_start' &&
          typeof entry.data?.toolCallId === 'string' && typeof entry.data?.intent === 'string' && entry.data.intent.trim()) {
        intents.set(entry.data.toolCallId, entry.data.intent.trim());
      }
      const m = asMessage(entry);
      const previous = Object.hasOwn(entry, 'parentId') ? entry.parentId : last;
      last = entry.id ?? nodes.size;
      nodes.set(last, {previous, message: m});
      leaf = entry.activeLeafId === undefined ? last : entry.activeLeafId;
      if (leaf === last) fallback = leaf;
    }
  } finally { lines.close(); }
  const result = [];
  if (leaf != null && !nodes.has(leaf)) leaf = fallback;
  while (nodes.has(leaf)) {
    const {message: m, previous} = nodes.get(leaf);
    nodes.delete(leaf);
    if (m) {
      if (intents.size && m.role === 'assistant' && Array.isArray(m.content)) {
        for (const b of m.content) if (b?.type === 'toolCall' && !b.intent && b.id && intents.has(b.id)) b.intent = intents.get(b.id);
      }
      const value = project(m);
      if (value) result.push(value);
    }
    leaf = previous;
  }
  return result.reverse();
}

function isSessionPath(root, file) {
  if (!path.isAbsolute(file) || !file.endsWith('.jsonl')) return false;
  const relative = path.relative(root, file);
  return !path.isAbsolute(relative) && !relative.startsWith('..' + path.sep) && relative.split(path.sep).length === 2;
}

async function transcript({file}) {
  const {sessions:root} = require('./engine.cjs').paths();
  if (typeof file !== 'string' || !path.isAbsolute(file)) throw Error('缺少会话文件');
  file = path.resolve(file);
  if (!isSessionPath(root, file)) throw Error('只能读取 OMP 会话目录下的记录');
  try {
    if (!(await fs.lstat(path.dirname(file))).isDirectory() || !(await fs.lstat(file)).isFile()) {
      throw Error('只能读取 OMP 会话目录下的记录');
    }
  } catch (err) {
    if (err.code !== 'ENOENT' || process.env.FORGE_SQL_PRIMARY !== '1' ||
        !require('./sql-history-reader.cjs').sqlJournalStat(file)) throw err;
  }
  return hydrateImages(await branch(file, m => m));
}

// Live tool results and saved messages use the same content-addressed store.
// The desktop accepts a digest only, never a renderer-supplied file path.
async function readImageBlob(hash, legacyAgent) {
  if (typeof hash !== 'string' || !/^[a-f0-9]{64}$/.test(hash)) throw Error('无效的图片引用');
  const primary = !legacyAgent && process.env.FORGE_SQL_PRIMARY === '1';
  const agent = primary ? path.join(process.env.FORGE_DATA, 'runtime') : legacyAgent || require('./engine.cjs').paths().agent;
  try {
    const handle = await openHistoryFile(path.join(agent, 'blobs', hash), legacyAgent);
    try { return await handle.readFile('base64'); } finally { await handle.close(); }
  } catch (err) {
    if (err.code !== 'ENOENT') throw err;
    if (primary) return (await require('./sql-history-reader.cjs').sqlBlob(hash))?.toString('base64');
  }
}

async function hydrateImages(messages, legacyAgent) {
  const images = [];
  function collect(block) {
    if (typeof block?.data !== 'string') return;
    const match = /^(?:data:[^;,]+;base64,)?blob:sha256:([a-f0-9]{64})$/.exec(block.data);
    if (match) images.push({block, hash:match[1]});
  }
  for (const m of messages) {
    if (Array.isArray(m.content)) for (const block of m.content) {
      if (block?.type === 'image') collect(block);
    }
    const files = m.role === 'fileMention' ? m.files : m.customType === 'forge-file-mention' ? m.details?.files : null;
    if (Array.isArray(files)) for (const file of files) collect(file?.video?.preview || file?.image);
    if (m.customType === 'image-attachment') collect(m.details);
    if (m.customType === 'video-attachment') collect(m.details?.preview);
  }
  if (!images.length) return messages;
  await parallel(images, 4, async ({block, hash}) => {
    const data = await readImageBlob(hash, legacyAgent);
    if (data != null) block.data = data;
    else { block.type = 'text'; block.text = '[图片文件已丢失]'; delete block.data; }
  });
  return messages;
}

function includes(m, query) {
  const contains = text => typeof text === 'string' && text.toLowerCase().includes(query);
  if (contains(messageText(m)) || contains(m.errorMessage) || contains(m.command) || contains(m.toolName)) return true;
  return Array.isArray(m.content) && m.content.some(b => b?.type === 'thinking' ? contains(b.thinking) :
    b?.type === 'toolCall' && (contains(b.name) || contains(JSON.stringify(b.arguments))));
}

function cachedMatch({row, queries}, query) {
  if ([row.title, row.preview, row.id, row.cwd].some(v => v?.toLowerCase().includes(query))) return true;
  if (queries.has(query)) return queries.get(query);
  for (const [term, hit] of queries) if (!hit && query.includes(term)) return false;
}

// Keep JSON decoding for full-text queries off the daemon's RPC/terminal loop.
// Only paths and hit positions cross the worker boundary, never message bodies.
if (parentPort && workerData?.forgeHistory) {
  const {files, query} = workerData;
  // Finish exporting openHistoryFile before the SQL fallback can require it.
  setImmediate(()=>parallel(files, 4, async (file, index) => {
    try {
      const found = await branch(file, m => includes(m, query), workerData.legacyAgent);
      parentPort.postMessage([index, found.length > 0]);
    } catch (err) {
      if (!['ENOENT','EACCES','EPERM','EBUSY'].includes(err.code)) throw err;
    }
  }).catch(error => parentPort.postMessage({error:error.message})));
}

function searchFiles(records, query, hits, legacyAgent) {
  return new Promise((resolve, reject) => {
    const worker = new Worker(__filename, {workerData:{forgeHistory:true, query, legacyAgent, files:records.map(r => r.row.file)}});
    worker.on('message', message => {
      if (message.error) return reject(Error(message.error));
      const [index, hit] = message;
      const {queries, row} = records[index];
      if (queries.size >= 32) queries.delete(queries.keys().next().value);
      queries.set(query, hit);
      if (hit) hits.add(row.id);
    });
    worker.on('error', reject);
    worker.on('exit', code => code ? reject(Error('会话检索进程已退出')) : resolve());
  });
}

// `omp mv` operates on an entire project, even with --virtual. Run the bundled
// single-session SDK in a trusted, ephemeral CLI extension instead. It owns lease
// checks, artifacts, rollback, previousSessionFiles and destination encoding.
async function relocate(ompPath, {file, id, cwd}, to) {
  const temp = await fs.mkdtemp(path.join(os.tmpdir(), 'forge-move-'));
  const extension = path.join(temp, 'move.ts');
  const report = path.join(temp, 'result.json');
  try {
    await fs.writeFile(extension, `
import { SessionManager } from '@oh-my-pi/pi-coding-agent';
import { writeFile } from 'node:fs/promises';
const {file, id, cwd, to, report} = ${JSON.stringify({file, id, cwd, to, report})};
export default async function () {
  try {
    const manager = await SessionManager.open(file, undefined, undefined, {throwIfMissing:true, initialCwd:cwd});
    try {
      if (manager.getSessionId() !== id) throw Error('会话标识已变化，请刷新列表');
      await manager.moveTo(to);
    } finally { await manager.close(); }
    await writeFile(report, '{}');
  } catch (error) { await writeFile(report, JSON.stringify({error:String(error.message || error)})); }
}
`, {flag:'wx', mode:0o600});
    const launch = run(ompPath, ['--mode','rpc','--no-session','--no-ui','--no-skills','--no-context-files',
      '--no-rules','--trusted-extension',extension], {env:require('./engine.cjs').engineEnv(),cwd:temp, windowsHide:true, maxBuffer:4*1024*1024});
    const child = launch.child;
    // EOF during startup could cancel extension discovery. Never send a model prompt.
    createInterface({input:child.stdout, crlfDelay:Infinity}).on('line', line => {
      if (parse(line)?.type === 'ready') child.stdin.end();
    });
    const outcome = await launch.catch(error => error);
    // A later CLI startup failure cannot undo a completed SDK operation.
    const result = await fs.readFile(report, 'utf8').catch(err => {
      if (err.code !== 'ENOENT') throw err;
      throw Error(outcome.stderr?.trim() || outcome.message || 'OMP 未加载会话迁移扩展');
    });
    const {error} = JSON.parse(result);
    if (error) throw Error(error);
  } finally { await fs.rm(temp, {recursive:true, force:true}); }
}

function createProjectIndex(root, legacyAgent, storage, {strict = false} = {}) {
  let cache = new Map(), scanning;

  async function scan() {
    const primary = !legacyAgent && storage?.primary === true;
    if (primary) await storage.ready;
    let dirs;
    try {
      if (legacyAgent && path.relative(root, await fs.realpath(root))) throw Error('旧历史目录不能包含符号链接');
      dirs = await fs.readdir(root, {withFileTypes:true});
    } catch (err) {
      // A persistent index may prune absent sessions only after a complete scan.
      if (strict || err.code !== 'ENOENT') throw err;
      dirs = [];
    }
    const files = [], next = new Map();
    await parallel(dirs, 12, async dir => {
      if (!dir.isDirectory()) return;
      const bucket = path.join(root, dir.name);
      try {
        for (const f of await fs.readdir(bucket, {withFileTypes:true})) {
          if (f.isFile() && f.name.endsWith('.jsonl')) files.push(path.join(bucket, f.name));
        }
      } catch (err) { if (strict || !['ENOENT','EACCES','EPERM'].includes(err.code)) throw err; }
    });
    await parallel(files, 16, async file => {
      try {
        const stat = await fs.lstat(file);
        if (!stat.isFile()) return;
        let r = primary ? cache.get(file) : storage?.record(file,stat) || cache.get(file);
        if (!r || stat.mtimeMs !== r.row.updated || stat.size !== r.size || stat.ctimeMs !== r.changed ||
            (strict && (r.stat.dev !== stat.dev || r.stat.ino !== stat.ino))) {
          const previous = primary ? storage.record?.(file, stat) || r : r;
          r = await sample(file, stat, legacyAgent, previous);
        }
        if (r && strict) r.stat = stat;
        if (r) next.set(file, r);
      } catch (err) { if (strict || !['ENOENT','EACCES','EPERM','EBUSY'].includes(err.code)) throw err; }
    });
    cache = next;
    // Keep the stat cache disk-only. A checkout can preserve the archived timestamps.
    const active = [...next.values()];
    if (!primary) return latest(active);
    const ids = new Set(active.map(r => r.row.id));
    const archived = storage.catalog().filter(({row}) =>
      isSessionPath(root, row.file) && !next.has(row.file) && !ids.has(row.id));
    return latest([...archived, ...active]);
  }

  function records() {
    return scanning ??= scan().finally(() => { scanning = null; });
  }

  async function search({text}) {
    const query = text.trim().toLowerCase();
    if (!query) return [];
    const entries = await records();
    const hits = new Set(), missing = [];
    for (const r of entries) {
      const matched = cachedMatch(r, query);
      if (matched) hits.add(r.row.id);
      else if (matched === undefined) missing.push(r);
    }
    // The public text index excludes tool output and custom messages. Keep the
    // original branch search for those fields and for not-yet-synced records.
    if (missing.length && storage) {
      const found=new Set(await storage.matches(query));
      for (const r of missing) if (found.has(r.row.id) && storage.current(r)) hits.add(r.row.id);
    }
    if (missing.length) await searchFiles(missing.filter(r=>!hits.has(r.row.id)), query, hits, legacyAgent);
    return entries.filter(r => hits.has(r.row.id)).map(r => r.row.id);
  }

  async function unique(id) {
    await records();
    const shared = new Set();
    const selected = latest([...cache.values()], shared).find(r => r.row.id === id);
    if (shared.has(id)) throw Error('此对话关联多份会话记录，无法安全地单独删除');
    return selected;
  }

  return {records, unique, search, get scanning(){return scanning}, projectRows: async () => (await records()).map(record=>record.row)};
}

module.exports = function({ompPath, call, storage}) {
  const {sessions:root} = require('./engine.cjs').paths();
  const index = createProjectIndex(root,undefined,storage);
  const {records, unique, search, projectRows} = index;
  let listing;
  const moving = new Set();

  async function leases(ids) {
    const held = new Set(), unknown = new Set();
    const batches = [];
    let batch, size = 0;
    for (const id of ids) {
      // Leave room for Windows argument quoting and the executable path.
      if (!batch || size + id.length > 14000) { batch = []; batches.push(batch); size = 0; }
      batch.push(id); size += id.length + 3;
    }
    await parallel(batches, 2, async group => {
      try {
        const {stdout} = await run(ompPath, ['session','lease','--json','--', ...group], {env:require('./engine.cjs').engineEnv(),windowsHide:true, timeout:15000});
        const result = JSON.parse(stdout);
        for (const id of result.held) held.add(id);
        for (const id of result.unknown) unknown.add(id);
      } catch (error) {
        if (!error.code && !(error instanceof SyntaxError)) throw error;
        for (const id of group) unknown.add(id);
      }
    });
    return {held, unknown};
  }

  async function list() {
    const entries = await records();
    const {held, unknown} = await leases(entries.map(r => r.row.id));
    const own = new Set((await call('workers')).map(w => w.sid || w.id));
    return entries.map(({row}) => ({...row, held: own.has(row.id) ? false : unknown.has(row.id) ? undefined : held.has(row.id)}));
  }

  async function move({id, sid = id, cwd, to, file}) {
    if (!sid || !path.isAbsolute(to) || !(await fs.stat(to)).isDirectory()) throw Error('请选择已有的目标文件夹');
    if (moving.has(sid)) throw Error('正在迁移此会话');
    moving.add(sid);
    let pinned=false;
    try {
      const destination = await fs.realpath(to);
      const source = (await records()).find(r => r.row.id === sid)?.row;
      if (!source) throw Error('未找到已保存的会话，请刷新历史记录');
      if ((file && path.relative(source.file,file)) || (cwd && path.relative(source.cwd,cwd))) throw Error('会话位置已变化，请刷新历史记录');
      if (!path.relative(source.cwd, destination)) return {cwd:source.cwd, file:source.file};
      const worker = (await call('workers')).find(w => (w.sid || w.id) === sid);
      if (worker?.busy) throw Error('请等待会话空闲后再迁移');
      if (worker) await call('release', {id:worker.id});
      const {held, unknown} = await leases([sid]);
      if (held.has(sid)) throw Error('此会话正由其他 OMP 进程使用，关闭后才能迁移');
      if (unknown.has(sid)) throw Error('无法确认会话是否占用，已取消迁移');
      if (storage?.primary === true) {
        storage.pin?.(sid);
        pinned=true;
        await storage.checkout(sid);
      }
      await relocate(ompPath, source, destination);
      if (storage?.primary === true) await storage.checkpoint(true);
      if (index.scanning) await index.scanning;
      const moved = (await records()).find(r => r.row.id === sid && !path.relative(r.row.cwd, destination));
      if (!moved) throw Error('未能确认迁移后的会话位置，请刷新历史记录');
      return {cwd:moved.row.cwd, file:moved.row.file};
    } finally { if(pinned)storage.unpin?.(sid); moving.delete(sid); }
  }

  const searchBody = require('./history-body.cjs')(records, storage);
  const api = {history: () => listing ??= list().finally(() => { listing = null; }), search, searchBody, transcript, move, projectRows};
  // Private checks. These helpers are deliberately excluded from the daemon RPC table.
  Object.defineProperties(api, {
    scheduleOrigin: {value: async id => {
      const record = (await records()).find(r => r.row.id === id && r.row.source === 'omp' && r.row.forkTrigger !== 'task');
      if (!record || moving.has(id)) throw Error('未找到可用的 Forge 对话，请刷新后重试');
      if (record.clock?.leaf) return record.clock.leaf;
      // Header-only sessions and older archives may not have a cached cursor.
      return require('./sql-history-reader.cjs').withHistoryFile(record.row.file, null, async handle => {
        const clock = await scanClock(handle, (await handle.stat()).size);
        if (!clock || (!clock.leaf && (clock.lastPrompt || clock.lastReply))) throw Error('无法确认原对话分支，请打开对话后再试');
        return clock.leaf ?? null;
      });
    }},
    verifyLease: {value: async id => {
      const {held, unknown} = await leases([id]);
      if (unknown.has(id)) throw Error('无法确认 OMP 会话锁状态，已取消删除');
      if (held.has(id)) throw Error('会话正被其他 OMP 进程占用，请释放后重试');
    }},
    deletionTarget: {value: async ({id, cwd, file, fresh}) => {
      // Resolve by journal header, never by a renderer-provided filename. Do not
      // silently expose an older continuation or delete a sibling with a reused ID.
      const selected = await unique(id);
      if (!selected) {
        if (fresh && !file) return null;
        throw Error('未找到这条对话的记录，请刷新列表后重试');
      }
      const target = selected.row.file;
      // Resuming any journal can normalize the whole project bucket. Accept a
      // directory-only move of the same unique file, never a different journal.
      if (path.relative(cwd, selected.row.cwd) || (file && path.relative(file, target) &&
          (path.basename(file) !== path.basename(target) || path.relative(root, path.dirname(path.dirname(file))) ||
           await fs.lstat(file).catch(error => { if (error.code !== 'ENOENT') throw error; })))) throw Error('对话位置已变化，请刷新列表后重试');
      if (!(await fs.lstat(path.dirname(target))).isDirectory() || !(await fs.lstat(target)).isFile() ||
          path.relative(await fs.realpath(root), await fs.realpath(target)) !== path.relative(root, target)) throw Error('无法确认对话文件位置');
      const stat = await fs.stat(target);
      const current = await sample(target, stat);
      if (current?.row.id !== id || path.relative(cwd, current.row.cwd) || stat.ctimeMs !== selected.changed) throw Error('对话记录已变化，请刷新列表后重试');
      return {file:target, stat};
    }}
  });
  return api;
};

module.exports.createProjectIndex = createProjectIndex;
module.exports.sample = sample;
module.exports.openHistoryFile = openHistoryFile;
module.exports.asMessage = asMessage;
module.exports.hydrateImages = hydrateImages;
module.exports.readImageBlob = readImageBlob;

// get_messages is the model's compressed context. Build a separate display
// history from the selected leaf only, keeping live, uncommitted messages.
module.exports.displayHistory = function displayHistory(context, {entries, leafId}) {
  const intents = new Map();
  if (Array.isArray(entries)) {
    for (const e of entries) {
      if (e?.type === 'custom' && e.customType === 'tool_execution_start' &&
          typeof e.data?.toolCallId === 'string' && typeof e.data?.intent === 'string' && e.data.intent.trim()) {
        intents.set(e.data.toolCallId, e.data.intent.trim());
      }
    }
  }
  const attachIntents = list => {
    if (!intents.size || !Array.isArray(list)) return list;
    for (const m of list) {
      if (m?.role === 'assistant' && Array.isArray(m.content)) {
        for (const b of m.content) if (b?.type === 'toolCall' && !b.intent && b.id && intents.has(b.id)) b.intent = intents.get(b.id);
      }
    }
    return list;
  };
  attachIntents(context);
  const summary = context.findLast(m => m.role === 'compactionSummary');
  if (!summary || !Array.isArray(entries)) return context;
  const byId = new Map(entries.map(e => [e.id, e]));
  const branch = [];
  for (let node = byId.get(leafId); node; node = byId.get(node.parentId)) {
    byId.delete(node.id);
    branch.push(node);
  }
  const marker = branch.find(e => e.type === 'compaction');
  if (!marker || Date.parse(marker.timestamp) !== +new Date(summary.timestamp)) return context;
  const history = attachIntents(branch.reverse().map(asMessage).filter(Boolean));
  const key = m => `${m.role}/${m.timestamp}/${m.toolCallId || ''}`;
  const persisted = new Set(history.map(key));
  const tail = context.slice(context.lastIndexOf(summary) + 1);
  const last = tail.findLastIndex(m => m.timestamp != null && persisted.has(key(m)));
  if (last < 0 && tail.some(m => m.timestamp == null || m.timestamp < summary.timestamp)) return context;
  return history.concat(tail.slice(last + 1));
};
