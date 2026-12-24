'use strict';
const fs = require('node:fs/promises');
const { existsSync } = require('node:fs');
const path = require('node:path');
const { homedir } = require('node:os');
const { createHash } = require('node:crypto');
const data = process.env.FORGE_PRIVATE_ROOT ? path.join(process.env.FORGE_PRIVATE_ROOT, 'data', 'plugin-data', 'local-comfyui')
  : path.join(process.env.ANTIGRAVITY_GEMINI_DIR || path.join(homedir(), '.gemini'), 'antigravity', 'plugin_data', 'local-comfyui');
const media = /\.(?:jpe?g|webp|png|gif|bmp|avif|mp4|webm|wav|mp3|flac|ogg|opus|m4a)$/i;
const local = file => typeof file === 'string' && path.isAbsolute(file) && !/^[\\/]{2}/.test(file) && !/[:\0]/.test(file.replace(/^[a-z]:[\\/]/i,''));
const key = file => local(file) ? path.resolve(file).toLowerCase() : '';
const array = value => Array.isArray(value) ? value : [];
const text = value => typeof value === 'string' ? value : '';

function localDirectory(dir) {
  if (!local(dir) || (process.platform === 'win32' && !/^[a-z]:[\\/]/i.test(dir))) return '';
  const absolute = path.resolve(dir);
  return absolute === path.parse(absolute).root ? '' : absolute;
}

function comfyPort() {
  const port = process.env.FORGE_COMFY_PORT || '8188';
  if (!/^\d{1,5}$/.test(port) || +port < 1 || +port > 65535) throw Error('ComfyUI 端口无效');
  return Number(port);
}

// Resolve only when opening a monitor. The standalone runtime sits inside the Forge installation.
function comfyRoot() {
  const configured = process.env.FORGE_COMFY_ROOT;
  if (configured) {
    const root = localDirectory(configured);
    if (!root) throw Error('FORGE_COMFY_ROOT 必须是本机安装目录的绝对路径');
    return root;
  }
  if (comfyPort() !== 8188) return '';
  const app = path.resolve(__dirname, '..');
  const forge = path.basename(app).startsWith('.forge-runtime-') ? path.dirname(app) : app;
  const sibling = path.resolve(forge, '../ComfyUI_windows_portable');
  return existsSync(path.join(sibling, 'ComfyUI', 'main.py')) ? sibling : '';
}

async function tail(file, limit) {
  const handle = await fs.open(file, 'r');
  try {
    const {size} = await handle.stat();
    const length = Math.min(size, limit), buffer = Buffer.allocUnsafe(length);
    const {bytesRead} = await handle.read(buffer, 0, length, size - length);
    return buffer.toString('utf8', 0, bytesRead);
  } finally { await handle.close(); }
}
async function json(file, diagnostics) {
  try {
    const value = JSON.parse(await tail(file, 1024 * 1024));
    if (!value || typeof value !== 'object' || Array.isArray(value)) throw Error('需要 JSON 对象');
    return value;
  } catch (error) {
    if (error.code !== 'ENOENT') diagnostics.push(`${path.basename(file)} · ${error.message}`);
    return {};
  }
}

async function snapshot({sid, cwd, scope = 'session'}) {
  if (!['session','workspace','all'].includes(scope)) throw Error('未知的媒体范围');
  const diagnostics = [], workspace = key(cwd);
  const sessionId = /^[\w.-]{1,160}$/.test(sid || '') ? sid : '';
  const hash = createHash('sha1').update(workspace.replace(/[\\/]+$/, '')).digest('hex').slice(0,12);
  const [status, project, session, policy] = await Promise.all([
    json(path.join(data, 'status.json'), diagnostics),
    workspace && scope !== 'all' ? json(path.join(data, 'workspaces', hash + '.json'), diagnostics) : {},
    sessionId && scope === 'session' ? json(path.join(data, 'sessions', sessionId + '.json'), diagnostics) : {},
    json(path.join(data, 'studio_policy.json'), diagnostics)
  ]);
  if (!Object.keys(status).length) diagnostics.push('未读取到插件运行状态，仍可查看服务队列和设备数据。');
  const settings = Object.create(null);
  for (const [source, record] of [['全局',policy],['项目',project.policy_overrides],['会话',session.policy_overrides]]) {
    for (const [name, value] of Object.entries(record || {})) {
      if (/^(?:default_\w+|tela_ram_cache|sdcpp_ram_cache)$/.test(name) && ['boolean','number','string'].includes(typeof value)) {
        settings[name] = {source, value:String(value)};
      }
    }
  }
  function matches(row) {
    if (scope === 'session') return !!sessionId && row.session_id === sessionId;
    if (scope === 'all') return true;
    return !!workspace && (key(row.workspace) === workspace || (!row.workspace && array(row.output_paths).some(file => key(file).startsWith(workspace + path.sep))));
  }
  return {matches, diagnostics, status, project, session, settings, workspace};
}

async function historyRows(diagnostics) {
  const file = path.join(data, 'history.jsonl');
  let source;
  try { source = await tail(file, 2 * 1024 * 1024); }
  catch (error) {
    if (error.code !== 'ENOENT') diagnostics.push('历史记录 · ' + error.message);
    return [];
  }
  const rows = [];
  for (const line of source.split(/\r?\n/).slice(-501).reverse()) {
    if (!line.trim()) continue;
    try {
      const row = JSON.parse(line);
      if (row && typeof row === 'object') rows.push(row);
    } catch { /* The tail may begin or end inside a record. */ }
  }
  return rows;
}
async function mapLimited(items, fn) {
  const iterator = items.values();
  await Promise.all(Array.from({length:Math.min(12, items.length)}, async () => {
    for (const item of iterator) await fn(item);
  }));
}

async function library(params, artifacts) {
  const {scope = 'session'} = params;
  const {matches, diagnostics, project, session, status, workspace} = await snapshot(params);
  // An already mounted MCP can use its own session ID. Associate a history
  // row only when its actual output path was returned to this revar_forge session.
  const linked = new Map();
  for (const item of artifacts) {
    if (item.sid === params.sid && item.tool !== '引用' && local(item.path) && media.test(item.path)) linked.set(key(item.path),item);
  }
  const history = (await historyRows(diagnostics)).filter(row => matches(row) || array(row.output_paths).some(file => {
    const recorded = linked.get(key(file));
    return recorded && Math.abs(recorded.time - row.timestamp * 1000) < 10 * 60 * 1000;
  })).slice(0,120);
  const rows = history.map(row => ({
    workflow:text(row.workflow), model:text(row.model), timestamp:Number(row.timestamp) || 0,
    status:text(row.status), sessionId:text(row.session_id), preview:(text(row.prompt_preview) || text(row.error)).slice(0,800),
    duration:Number(row.duration_sec) || 0,
    outputs:array(row.output_paths).filter(p => local(p) && media.test(p) && !/[\\/]scratch[\\/]/i.test(p))
  }));
  if (params.historyOnly) return {history:rows, diagnostics};
  const dirs = new Map(), candidates = new Map();
  for (const [name,item] of linked) if (/comfy/i.test(item.tool)) candidates.set(name,item.path);
  function addDir(dir) {
    const absolute = localDirectory(dir);
    if (absolute) dirs.set(absolute.toLowerCase(),absolute);
  }
  // Session results are exact history paths. Do not enumerate a shared output
  // directory just because the current session wrote a single file there.
  for (const row of rows) for (const file of row.outputs) candidates.set(key(file), file);
  if (scope === 'session' && params.includeDirectories) array(session.gallery_dirs).forEach(addDir);
  if (scope !== 'session') {
    array(project.gallery_dirs).forEach(addDir);
    for (const [folder, values] of Object.entries(status.workspace_galleries || {})) {
      if (scope === 'all' || (workspace && key(folder) === workspace)) array(values).forEach(addDir);
    }
    for (const dir of [...array(status.gallery_dirs), status.gallery_dir]) {
      if (scope === 'all' || (workspace && key(dir).startsWith(workspace + path.sep))) addDir(dir);
    }
    // Some MCP instances only save their gallery in the session record.
    for (const type of ['sessions','workspaces']) {
      const folder = path.join(data,type);
      let records;
      try { records = await fs.readdir(folder,{withFileTypes:true}); }
      catch (error) {
        if (error.code !== 'ENOENT') diagnostics.push(`${folder} · ${error.message}`);
        continue;
      }
      await mapLimited(records, async record => {
        if (!record.isFile() || !record.name.endsWith('.json')) return;
        const item = await json(path.join(folder,record.name),diagnostics);
        if (item.status === 'archived' || (scope !== 'all' && (!workspace || key(item.workspace) !== workspace))) return;
        array(item.gallery_dirs).forEach(addDir);
      });
    }
    if (scope === 'all' && !dirs.size) {
      addDir(process.env.FORGE_COMFY_OUTPUT_DIR);
      const outputs = path.join(data, 'outputs');
      if (existsSync(outputs)) addDir(outputs);
    }
  }
  for (const dir of dirs.values()) {
    try {
      const entries = await fs.readdir(dir, {withFileTypes:true});
      for (const entry of entries) {
        if (!entry.isFile() || !media.test(entry.name)) continue;
        const file = path.join(dir,entry.name);
        candidates.set(key(file),file);
      }
    } catch (error) { diagnostics.push(`${dir} · ${error.code || error.message}`); }
  }
  const items = [];
  await mapLimited([...candidates.values()], async file => {
    let info;
    try { info = await fs.lstat(file); }
    catch (error) {
      if (error.code !== 'ENOENT' && diagnostics.length < 12) diagnostics.push(`${file} · ${error.code}`);
      return;
    }
    if (!info.isFile()) return;
    items.push({path:file, name:path.basename(file), dir:path.dirname(file), mtime:info.mtimeMs, size:info.size,
      kind:/\.(?:mp4|webm)$/i.test(file) ? 'video' : /\.(?:wav|mp3|flac|ogg|opus|m4a)$/i.test(file) ? 'audio' : 'image'});
  });
  items.sort((a,b) => b.mtime - a.mtime);
  return {hasDirectories:array(session.gallery_dirs).some(local), total:items.length, items:items.slice(0,240), diagnostics};
}
module.exports = {snapshot, library, tail, data, media, local, text, comfyRoot, comfyPort};
