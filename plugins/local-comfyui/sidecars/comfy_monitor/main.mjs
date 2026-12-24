import { execFile, spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { once } from 'node:events';
import { dataDir as DATA_DIR, sessionId, workspace } from '../../records.mjs';
import { runningVersion, guardStatus, version } from '../../runtime.mjs';
import { backgroundRunning, comfyScript, guardEnabled } from '../../local.mjs';
import { port, request, liveState, includePreviews, preparePreview } from './live.mjs';
import { closeSync, existsSync, fstatSync, lstatSync, mkdirSync, openSync, readdirSync, readFileSync, readSync, realpathSync, renameSync, statSync, unlinkSync } from 'node:fs';
import { basename, dirname, extname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { DatabaseSync } from 'node:sqlite';
import { Response, SidecarApp } from 'sidecar_sdk';

const execFileAsync = promisify(execFile);
const __dirname = dirname(fileURLToPath(import.meta.url));
if (!DATA_DIR) throw Error('未提供 Forge 监控数据目录');
const STATUS_PATH = join(DATA_DIR, 'status.json');
const STUDIO_POLICY_PATH = join(DATA_DIR, 'studio_policy.json');
const HISTORY_PATH = join(DATA_DIR, 'history.jsonl');
const SESSIONS_DIR = join(DATA_DIR, 'sessions');
const WORKSPACES_DIR = join(DATA_DIR, 'workspaces');
const comfyRoot = process.env.FORGE_COMFY_ROOT;
const COMFY_USER_LOG = comfyRoot && join(comfyRoot, 'ComfyUI', 'user', 'comfyui.log');

const MIME_BY_EXT = {
  '.gif': 'image/gif',
  '.mov': 'video/quicktime',
  '.mkv': 'video/x-matroska',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
  '.mp4': 'video/mp4',
  '.webm': 'video/webm',
  '.wav': 'audio/wav',
  '.mp3': 'audio/mpeg',
  '.flac': 'audio/flac',
  '.ogg': 'audio/ogg',
  '.opus': 'audio/opus',
  '.m4a': 'audio/mp4',
};
const AUDIO_EXTS = new Set(['.wav', '.mp3', '.flac', '.ogg', '.opus', '.m4a']);

function readJsonSafe(filePath, fallback) {
  try {
    if (!existsSync(filePath)) return fallback;
    return JSON.parse(readFileSync(filePath, 'utf-8'));
  } catch {
    return fallback;
  }
}

function readHistorySafe(limit = 12) {
  try {
    if (!existsSync(HISTORY_PATH)) return [];
    const fd = openSync(HISTORY_PATH, 'r');
    let lines;
    try {
      const size = fstatSync(fd).size;
      const buf = Buffer.alloc(Math.min(size, 2 * 1024 * 1024));
      readSync(fd, buf, 0, buf.length, size - buf.length);
      lines = buf.toString('utf8').trim().split(/\r?\n/);
    } finally { closeSync(fd); }
    const items = [];
    for (const line of lines.slice(-limit).reverse()) {
      try {
        items.push(JSON.parse(line));
      } catch {
        // skip malformed line
      }
    }
    return items;
  } catch {
    return [];
  }
}

const NVML_CACHE_TTL_MS = 2500;
let nvmlCache = { ts: 0, gpu: null, background_running: null };
let nvmlInFlight = null;

async function fetchNvmlTelemetryFresh() {
  const [gpuRes, appsRes] = await Promise.allSettled([
    execFileAsync(
      'nvidia-smi',
      [
        '--query-gpu=name,utilization.gpu,memory.used,memory.total,power.draw,power.limit,temperature.gpu,clocks.mem',
        '--format=csv,noheader,nounits',
      ],
      { timeout: 4500, windowsHide: true }
    ),
    backgroundRunning(port, args => execFileAsync('nvidia-smi', args, { timeout: 4500, windowsHide: true })),
  ]);

  let gpu = nvmlCache.gpu;
  if (gpuRes.status === 'fulfilled') {
    const first = gpuRes.value.stdout.trim().split(/\r?\n/)[0];
    if (first) {
      const parts = first.split(',').map((s) => s.trim());
      if (parts.length >= 8) {
        gpu = {
          name: parts[0],
          utilization_gpu: Number(parts[1]),
          memory_used_mb: Number(parts[2]),
          memory_total_mb: Number(parts[3]),
          power_draw_w: Number(parts[4]),
          power_limit_w: Number(parts[5]),
          temperature_c: Number(parts[6]),
          mem_clock_mhz: Number(parts[7]),
        };
      }
    }
  }

  return { ts: Date.now(), gpu, background_running: appsRes.value ?? null };
}

async function queryNvmlTelemetry() {
  const now = Date.now();
  if (now - nvmlCache.ts < NVML_CACHE_TTL_MS && nvmlCache.gpu !== null) {
    return nvmlCache;
  }
  if (!nvmlInFlight) {
    nvmlInFlight = fetchNvmlTelemetryFresh()
      .then((res) => {
        nvmlCache = res;
        return res;
      })
      .finally(() => {
        nvmlInFlight = null;
      });
  }
  return nvmlInFlight;
}

const ANSI_RE = /\x1b\[[0-9;?]*[ -/]*[@-~]|\x1b\][^\x07]*\x07/g;

function normalizeLogText(rawText, maxLines) {
  const clean = String(rawText || '').replace(ANSI_RE, '');
  const lines = [];
  for (const rawLine of clean.split('\n')) {
    if (rawLine.includes('\r')) {
      const segs = rawLine.split('\r').filter((s) => s.length > 0);
      lines.push(segs.length ? segs[segs.length - 1] : '');
    } else {
      lines.push(rawLine);
    }
  }
  while (lines.length && lines[lines.length - 1] === '') {
    lines.pop();
  }
  const tail = lines.slice(-maxLines);
  return { text: tail.join('\n'), line_count: tail.length };
}

function readLogTailFile(filePath, maxBytes = 32768, maxLines = 80) {
  if (!existsSync(filePath)) return null;
  let fd;
  try {
    fd = openSync(filePath, 'r');
    const st = fstatSync(fd);
    const readSize = Math.min(st.size, maxBytes);
    if (readSize <= 0) return { text: '', line_count: 0 };
    const startPos = Math.max(0, st.size - readSize);
    const buf = Buffer.allocUnsafe(readSize);
    const bytesRead = readSync(fd, buf, 0, readSize, startPos);
    let txt = buf.slice(0, bytesRead).toString('utf-8');
    if (startPos > 0) {
      const nl = txt.indexOf('\n');
      if (nl >= 0) txt = txt.slice(nl + 1);
    }
    return normalizeLogText(txt, maxLines);
  } catch {
    return null;
  } finally {
    if (fd !== undefined) {
      try {
        closeSync(fd);
      } catch {
        // ignore close error
      }
    }
  }
}

async function queryComfyLogs(maxLines = 150) {
  try {
    const data = await (await request('/internal/logs/raw')).json();
    const text = data.entries.slice(-500).map(e => String(e?.m ?? '')).join('').slice(-65536);
    return { available: true, source: 'internal/logs/raw', ...normalizeLogText(text, maxLines) };
  } catch {
    // Fallback to user/comfyui.log tail when offline or restarting
  }

  const fallback = COMFY_USER_LOG && readLogTailFile(COMFY_USER_LOG, 32768, Math.min(80, maxLines));
  if (fallback) {
    return {
      available: true,
      source: 'user/comfyui.log (离线缓存)',
      text: fallback.text,
      line_count: fallback.line_count,
    };
  }
  return { available: false, source: 'none', text: '', line_count: 0 };
}

function readOptionalMeta(filePath) {
  const metaPath = `${filePath}.meta.json`;
  if (!existsSync(metaPath)) return null;
  try {
    const m = JSON.parse(readFileSync(metaPath, 'utf-8'));
    const extra = m.extra || {};
    return {
      workflow: m.workflow || '',
      duration_sec: m.duration_sec ?? null,
      width: extra.width ?? null,
      height: extra.height ?? null,
      seed: extra.seed ?? null,
      engine: extra.engine ?? null,
      precision: extra.precision ?? null,
      bpm: extra.bpm ?? null,
      target_duration_sec: extra.target_duration_sec ?? null,
    };
  } catch {
    return null;
  }
}

function workspaceUriToPath(uri) {
  const raw = String(uri || '').trim();
  if (!raw) return '';
  if (!raw.startsWith('file:')) return raw;
  let p = decodeURIComponent(raw.replace(/^file:\/\//, ''));
  if (/^\/[A-Za-z]:/.test(p)) p = p.slice(1);
  return p.replace(/\//g, '\\');
}

function normPathLower(p) {
  try {
    return realpathSync(p).toLowerCase().replace(/[\\/]+$/, '');
  } catch {
    return resolve(String(p || '')).toLowerCase().replace(/[\\/]+$/, '');
  }
}

function isPathInside(childPath, parentPath) {
  if (!childPath || !parentPath) return false;
  const c = normPathLower(childPath);
  const p = normPathLower(parentPath);
  return c === p || c.startsWith(p + '\\') || c.startsWith(p + '/');
}

function workspaceHash(wsPath) {
  const norm = normPathLower(wsPath);
  if (!norm) return '';
  return createHash('sha1').update(norm, 'utf8').digest('hex').slice(0, 12);
}

function readAllSessions(includeArchived = false) {
  if (!existsSync(SESSIONS_DIR)) return [];
  let entries;
  try {
    entries = readdirSync(SESSIONS_DIR, { withFileTypes: true });
  } catch {
    return [];
  }
  const out = [];
  for (const ent of entries) {
    if (!ent.isFile() || !ent.name.endsWith('.json') || ent.name.startsWith('.')) continue;
    const raw = readJsonSafe(join(SESSIONS_DIR, ent.name), null);
    if (!raw || typeof raw !== 'object') continue;
    const sid = String(raw.session_id || ent.name.slice(0, -5)).trim();
    if (!sid) continue;
    const st = String(raw.status || 'active').trim().toLowerCase();
    if (!includeArchived && st === 'archived') continue;
    const ws = String(raw.workspace || '').trim();
    out.push({
      session_id: sid,
      image_days: Array.isArray(raw.image_days) ? raw.image_days.filter(d => typeof d === 'string' && d.trim()) : [],
      workspace: ws,
      workspace_label: ws ? basename(ws) || ws : '',
      title: String(raw.title || '').trim(),
      gallery_dirs: Array.isArray(raw.gallery_dirs) ? raw.gallery_dirs.filter((d) => typeof d === 'string' && d.trim()) : [],
      policy_overrides: raw.policy_overrides && typeof raw.policy_overrides === 'object' ? raw.policy_overrides : {},
      active_job: raw.active_job && typeof raw.active_job === 'object' ? raw.active_job : null,
      last_error: raw.last_error && typeof raw.last_error === 'object' ? raw.last_error : null,
      created_at: Number(raw.created_at || 0),
      updated_at: Number(raw.updated_at || 0),
      status: st,
    });
  }
  out.sort((a, b) => (b.updated_at || 0) - (a.updated_at || 0));
  return out;
}

// Resolve only sessions already known to this monitor. Project membership is
// independent of the optional work directory and of a project's ancestors.
function forgeLabels(sessions, currentTitle) {
  if (basename(DATA_DIR) !== 'local-comfyui' || basename(dirname(DATA_DIR)) !== 'plugin-data') return;
  const root = dirname(dirname(DATA_DIR));
  const scopes = readJsonSafe(join(root, 'scopes.json'), {});
  const index = join(root, 'conversations.sqlite');
  let db, lookup;
  try {
    if (existsSync(index)) {
      db = new DatabaseSync(index, { readOnly: true });
      lookup = db.prepare('SELECT title, cwd FROM chats WHERE id = ?');
    }
  } catch { /* A new or older Forge profile may not have a chat index. */ }
  try {
    for (const s of sessions) {
      let chat;
      try { chat = lookup?.get(s.session_id); } catch { lookup = null; }
      const active = s.session_id === sessionId;
      s.title = (active && currentTitle) || chat?.title || s.title || (active ? '当前对话' : '未命名对话');
      const projectId = scopes?.members?.['sid:' + s.session_id];
      const project = projectId && scopes.tree?.[projectId];
      if (project?.name) {
        s.project_key = 'project:' + projectId;
        s.workspace_label = project.name;
      } else {
        const cwd = chat?.cwd || (active && workspace) || s.workspace;
        s.project_key = cwd ? 'folder:' + normPathLower(cwd) : 'unassigned';
        s.workspace_label = cwd ? basename(cwd) || cwd : '未关联目录';
      }
    }
  } finally { db?.close(); }
}

function monitorProjects(sessions) {
  const groups = new Map();
  for (const s of sessions) {
    if (!groups.has(s.project_key)) groups.set(s.project_key, {
      project_key: s.project_key, workspace: s.workspace, label: s.workspace_label, session_count: 0,
    });
    groups.get(s.project_key).session_count++;
  }
  const labels = new Map();
  for (const group of groups.values()) {
    const n = (labels.get(group.label) || 0) + 1;
    labels.set(group.label, n);
    group.ordinal = n;
  }
  return [...groups.values()];
}

function readAllWorkspaces() {
  if (!existsSync(WORKSPACES_DIR)) return [];
  let entries;
  try {
    entries = readdirSync(WORKSPACES_DIR, { withFileTypes: true });
  } catch {
    return [];
  }
  const out = [];
  for (const ent of entries) {
    if (!ent.isFile() || !ent.name.endsWith('.json') || ent.name.startsWith('.')) continue;
    const raw = readJsonSafe(join(WORKSPACES_DIR, ent.name), null);
    if (!raw || typeof raw !== 'object' || !raw.workspace) continue;
    out.push({
      workspace: String(raw.workspace),
      workspace_key: String(raw.workspace_key || normPathLower(raw.workspace)),
      gallery_dirs: Array.isArray(raw.gallery_dirs) ? raw.gallery_dirs.filter((d) => typeof d === 'string' && d.trim()) : [],
      policy_overrides: raw.policy_overrides && typeof raw.policy_overrides === 'object' ? raw.policy_overrides : {},
      updated_at: Number(raw.updated_at || 0),
    });
  }
  out.sort((a, b) => (b.updated_at || 0) - (a.updated_at || 0));
  return out;
}

function readWorkspaceRecord(wsPath) {
  if (!wsPath) return null;
  const h = workspaceHash(wsPath);
  if (!h) return null;
  const raw = readJsonSafe(join(WORKSPACES_DIR, `${h}.json`), null);
  if (!raw || typeof raw !== 'object') return null;
  return {
    workspace: String(raw.workspace || wsPath),
    workspace_key: String(raw.workspace_key || normPathLower(wsPath)),
    gallery_dirs: Array.isArray(raw.gallery_dirs) ? raw.gallery_dirs.filter((d) => typeof d === 'string' && d.trim()) : [],
    policy_overrides: raw.policy_overrides && typeof raw.policy_overrides === 'object' ? raw.policy_overrides : {},
    updated_at: Number(raw.updated_at || 0),
  };
}

function collectKnownWorkspaces(status, sessions, workspaceRecs, currentWorkspace) {
  const map = new Map();
  const addWs = (ws, overridesObj) => {
    const raw = String(ws || '').trim();
    if (!raw) return;
    const norm = normPathLower(raw);
    if (!norm) return;
    const prev = map.get(norm) || {
      workspace: raw,
      workspace_key: norm,
      label: basename(raw) || raw,
      session_count: 0,
      has_overrides: false,
    };
    if (overridesObj && typeof overridesObj === 'object' && Object.keys(overridesObj).length > 0) {
      prev.has_overrides = true;
    }
    map.set(norm, prev);
  };
  if (currentWorkspace) addWs(currentWorkspace, null);
  for (const w of workspaceRecs || []) addWs(w.workspace, w.policy_overrides);
  const wsMap = status?.workspace_galleries;
  if (wsMap && typeof wsMap === 'object') {
    for (const k of Object.keys(wsMap)) addWs(k, null);
  }
  for (const s of sessions || []) {
    if (!s.workspace) continue;
    addWs(s.workspace, null);
    const norm = normPathLower(s.workspace);
    const entry = map.get(norm);
    if (entry) entry.session_count += 1;
  }
  return Array.from(map.values());
}

function resolveGalleryDirs(status, historyRows, opts = {}) {
  const { scope = 'all', workspacePath = '', sessionRec = null, sessions = [], workspaceRec = null, workspaceRecs = [] } = opts;
  const seen = new Set();
  const out = [];
  const pushDir = (raw) => {
    if (typeof raw !== 'string') return;
    const trimmed = raw.trim();
    if (!trimmed || !existsSync(trimmed)) return;
    let isDir = false;
    try {
      isDir = statSync(trimmed).isDirectory();
    } catch {
      isDir = false;
    }
    if (!isDir) return;
    const norm = normPathLower(trimmed);
    if (seen.has(norm)) return;
    seen.add(norm);
    out.push(trimmed);
  };

  if (scope === 'session') {
    if (!sessionRec) return [];
    for (const d of sessionRec.gallery_dirs || []) pushDir(d);
    for (const d of sessionRec.image_days || []) pushDir(d);
    for (const row of historyRows || []) {
      if (String(row.session_id || '') !== sessionRec.session_id) continue;
      for (const p of row.output_paths || []) {
        const low = String(p || '').toLowerCase();
        if (low && !low.includes('\\scratch\\') && existsSync(p)) {
          pushDir(dirname(p));
        }
      }
    }
    return out;
  }

  if (scope === 'workspace' && workspacePath) {
    const wsNorm = normPathLower(workspacePath);
    if (workspaceRec && Array.isArray(workspaceRec.gallery_dirs)) {
      for (const d of workspaceRec.gallery_dirs) pushDir(d);
    }
    for (const s of sessions || []) {
      if (s.workspace && normPathLower(s.workspace) === wsNorm) {
        for (const d of [...(s.gallery_dirs || []), ...(s.image_days || [])]) pushDir(d);
      }
    }
    const wsMap = status?.workspace_galleries;
    if (wsMap && typeof wsMap === 'object') {
      for (const [k, dirs] of Object.entries(wsMap)) {
        if (!Array.isArray(dirs)) continue;
        const kNorm = normPathLower(k);
        if (kNorm === wsNorm || isPathInside(k, workspacePath) || isPathInside(workspacePath, k)) {
          for (const d of dirs) {
            if (isPathInside(d, workspacePath) || kNorm === wsNorm) pushDir(d);
          }
        }
      }
    }
    if (Array.isArray(status?.gallery_dirs)) {
      for (const d of status.gallery_dirs) {
        if (isPathInside(d, workspacePath)) pushDir(d);
      }
    }
    if (typeof status?.gallery_dir === 'string' && isPathInside(status.gallery_dir, workspacePath)) {
      pushDir(status.gallery_dir);
    }
    for (const row of historyRows || []) {
      const rowWs = row.workspace ? normPathLower(row.workspace) : '';
      const rowInWs = rowWs === wsNorm || (row.workspace && isPathInside(row.workspace, workspacePath));
      for (const p of row.output_paths || []) {
        const low = String(p || '').toLowerCase();
        if (low && !low.includes('\\scratch\\') && existsSync(p) && (rowInWs || isPathInside(p, workspacePath))) {
          pushDir(dirname(p));
        }
      }
    }
    return out;
  }

  // 'all' / 'global': show active global dirs + active sessions + known workspace dirs
  if (Array.isArray(status?.gallery_dirs)) {
    for (const d of status.gallery_dirs) pushDir(d);
  }
  if (typeof status?.gallery_dir === 'string' && status.gallery_dir.trim()) {
    pushDir(status.gallery_dir);
  }
  for (const s of sessions || []) {
    for (const d of [...(s.gallery_dirs || []), ...(s.image_days || [])]) pushDir(d);
  }
  for (const w of workspaceRecs || []) {
    for (const d of w.gallery_dirs || []) pushDir(d);
  }
  const wsMap = status?.workspace_galleries;
  if (wsMap && typeof wsMap === 'object') {
    for (const dirs of Object.values(wsMap)) {
      if (Array.isArray(dirs)) {
        for (const d of dirs) pushDir(d);
      }
    }
  }
  if (out.length > 0) return out;

  for (const row of historyRows || []) {
    for (const p of row.output_paths || []) {
      const low = String(p || '').toLowerCase();
      if (low && !low.includes('\\scratch\\') && existsSync(p)) {
        pushDir(dirname(p));
        if (out.length > 0) return out;
      }
    }
  }

  return out;
}

function scanGalleryDirs(dirs, shared, perDirLimit = 80, totalLimit = 240) {
  const dirList = Array.isArray(dirs) ? dirs.filter(Boolean) : [];
  const seenFiles = new Set();
  const dirCounts = {};
  const allItems = [];
  let totalCountAll = 0;
  let anyExists = false;

  for (const dir of dirList) {
    dirCounts[dir] = 0;
    if (!existsSync(dir)) continue;
    let entries;
    try {
      entries = readdirSync(dir, { withFileTypes: true });
    } catch {
      continue;
    }
    anyExists = true;
    const folderLabel = basename(dir) || dir;
    const owners = shared.get(normPathLower(dir));
    const dirItems = [];
    for (const d of entries) {
      if (!d.isFile()) continue;
      if (owners) {
        const tag = /^\d{2}-\d{2}-\d{2}_([a-f0-9]{16})_[a-f0-9]{10}_\d+\./.exec(d.name);
        if (!tag || !owners.has(tag[1])) continue;
      }
      const ext = extname(d.name).toLowerCase();
      if (!MIME_BY_EXT[ext]) continue;
      const fullPath = join(dir, d.name);
      try {
        const realNorm = realpathSync(fullPath).toLowerCase();
        if (seenFiles.has(realNorm)) continue;
        seenFiles.add(realNorm);
        const st = statSync(fullPath);
        dirItems.push({
          source_dir: dir,
          folder_label: folderLabel,
          name: d.name,
          path: fullPath,
          mtime_ms: st.mtimeMs,
          size_kb: Math.round(st.size / 1024),
          is_video: ['.mp4', '.webm', '.mov', '.mkv'].includes(ext),
          is_audio: AUDIO_EXTS.has(ext),
          audio_ext: AUDIO_EXTS.has(ext) ? ext.slice(1).toUpperCase() : null,
          meta: readOptionalMeta(fullPath),
        });
      } catch {
        // skip inaccessible file
      }
    }
    dirItems.sort((a, b) => b.mtime_ms - a.mtime_ms);
    dirCounts[dir] = dirItems.length;
    totalCountAll += dirItems.length;
    allItems.push(...dirItems.slice(0, perDirLimit));
  }

  allItems.sort((a, b) => b.mtime_ms - a.mtime_ms);
  return {
    dirs: dirList,
    dir: dirList[0] || '',
    dir_counts: dirCounts,
    exists: anyExists,
    total_count: totalCountAll,
    items: allItems.slice(0, totalLimit),
  };
}

const app = new SidecarApp();
let visibleMedia = new Set();
app.page('/', () => readFileSync(join(__dirname, 'index.html'), 'utf8').replaceAll(':8188', ':' + port));

app.api(
  '/api/state',
  async (data) => {
    try {
      const conversationId = sessionId;
      const hostWorkspace = workspace;
      const selectedWorkspaceParam = workspaceUriToPath(data?.selectedWorkspace || '');
      const workspacePath = selectedWorkspaceParam || hostWorkspace;

      const rawScope = String(data?.scope || 'session').trim().toLowerCase();
      const requestedScope = rawScope === 'global' ? 'all' : rawScope;
      const requestedSessionId = String(data?.sessionId || '').trim();

      const sessions = readAllSessions(false);
      if (!sessions.some(s => s.session_id === sessionId)) {
        sessions.unshift({ session_id: sessionId, workspace, workspace_label: basename(workspace), title: '当前对话' });
      }
      forgeLabels(sessions, String(data?.forgeTitle || '').trim());
      const byId = new Map(sessions.map(s => [s.session_id, s]));
      const [nvml, live, comfyLogs, guard] = await Promise.all([
        queryNvmlTelemetry(), liveState(sessions, readHistorySafe(120)), queryComfyLogs(140),
        guardEnabled(port) ? guardStatus() : null,
      ]);
      const { comfy, history: historyAll } = live;
      const status = readJsonSafe(STATUS_PATH, {
        lease_active: false,
        idle_timeout_sec: 180,
        last_activity_ts: 0,
        active_job: null,
        last_error: null,
        gallery_dir: '',
        gallery_dirs: [],
        workspace_galleries: {},
      });
      const globalPolicy = readJsonSafe(STUDIO_POLICY_PATH, {});
      if (comfy.online && status.active_job?.prompt_id !== live.active?.prompt_id) status.active_job = live.active;
      const workspaceRecs = readAllWorkspaces();
      const grouped = sessions.some(s => s.project_key?.startsWith('project:') || s.project_key === 'unassigned');
      const knownWorkspaces = grouped ? monitorProjects(sessions) : collectKnownWorkspaces(status, sessions, workspaceRecs, hostWorkspace);
      const anchor = byId.get(requestedSessionId) || byId.get(sessionId);
      const project = grouped && requestedScope === 'workspace'
        ? knownWorkspaces.find(w => w.project_key === selectedWorkspaceParam) || knownWorkspaces.find(w => w.project_key === anchor.project_key)
        : null;
      const belongs = id => byId.get(id)?.project_key === project?.project_key;
      const members = project ? sessions.filter(s => belongs(s.session_id)) : [];

      let effectiveScope = 'all';
      if (requestedScope === 'session') {
        effectiveScope = 'session';
      } else if (requestedScope === 'workspace' && (project || workspacePath)) {
        effectiveScope = 'workspace';
      } else {
        effectiveScope = 'all';
      }

      const selectedSession = effectiveScope === 'session'
        ? sessions.find(s => s.session_id === (requestedSessionId || sessionId)) : null;
      const effectiveWorkspace = project ? project.workspace : selectedSession?.workspace || workspacePath;
      const workspaceRec = effectiveWorkspace ? readWorkspaceRecord(effectiveWorkspace) : null;

      let history;
      if (effectiveScope === 'session') {
        history = selectedSession
          ? historyAll.filter((row) => String(row.session_id || '') === selectedSession.session_id).slice(0, 24)
          : [];
      } else if (project) {
        history = historyAll.filter(row => belongs(row.session_id)).slice(0, 24);
      } else if (effectiveScope === 'workspace' && effectiveWorkspace) {
        const wsNorm = normPathLower(effectiveWorkspace);
        history = historyAll
          .filter((row) => {
            if (row.workspace) {
              const rNorm = normPathLower(row.workspace);
              return rNorm === wsNorm || isPathInside(row.workspace, effectiveWorkspace);
            }
            return (row.output_paths || []).some((p) => isPathInside(p, effectiveWorkspace));
          })
          .slice(0, 24);
      } else {
        history = historyAll.slice(0, 24);
      }

      const galleryDirs = project ? [...new Set(members.flatMap(sessionRec =>
        resolveGalleryDirs(status, historyAll, { scope: 'session', sessionRec })
      ))] : resolveGalleryDirs(status, historyAll, {
        scope: effectiveScope,
        workspacePath: effectiveWorkspace,
        sessionRec: selectedSession,
        sessions,
        workspaceRec,
        workspaceRecs,
      });
      const shared = new Map();
      if (effectiveScope !== 'all') {
        const visibleSessions = project ? members : selectedSession ? [selectedSession] : sessions.filter(s =>
          isPathInside(s.workspace, effectiveWorkspace));
        const owners = new Set(visibleSessions.map(s => createHash('sha256').update(s.session_id).digest('hex').slice(0, 16)));
        for (const s of sessions) for (const dir of s.image_days || []) shared.set(normPathLower(dir), owners);
      }
      const gallery = scanGalleryDirs(galleryDirs, shared);

      includePreviews(gallery, live.files, history);
      visibleMedia = new Set(gallery.items.map(item => item.path));

      // Compute effective policy and active overrides for the viewed scope
      const wsOverrides = workspaceRec?.policy_overrides || {};
      const sesOverrides = selectedSession?.policy_overrides || {};
      const effectivePolicy = { ...globalPolicy };
      const activeOverrides = {};
      if (effectiveScope === 'workspace' || effectiveScope === 'session') {
        for (const [k, v] of Object.entries(wsOverrides)) {
          if (v !== null && v !== undefined) {
            effectivePolicy[k] = v;
            activeOverrides[k] = { value: v, source: 'workspace', global_value: globalPolicy[k] };
          }
        }
      }
      if (effectiveScope === 'session') {
        for (const [k, v] of Object.entries(sesOverrides)) {
          if (v !== null && v !== undefined) {
            effectivePolicy[k] = v;
            activeOverrides[k] = { value: v, source: 'session', global_value: globalPolicy[k] };
          }
        }
      }

      // Identify the active job owner relative to the selected scope.
      const globalJob = status.active_job && typeof status.active_job === 'object' ? status.active_job : null;
      let jobOwnership = { state: 'none', owner_session_id: '', owner_workspace: '', owner_label: '' };
      if (globalJob) {
        const ownerSid = String(globalJob.session_id || '').trim();
        const ownerWs = String(globalJob.workspace || '').trim();
        const ownerSes = ownerSid ? sessions.find((s) => s.session_id === ownerSid) : null;
        const ownerTitle = ownerSes?.title || ownerSid || (ownerWs ? basename(ownerWs) : '外部调用');
        const ownerWsLabel = ownerSes?.workspace_label || (ownerWs ? basename(ownerWs) || ownerWs : '');
        const ownerLabel = ownerWsLabel && ownerTitle !== ownerWsLabel ? `${ownerTitle} · ${ownerWsLabel}` : ownerTitle;

        let state = 'global';
        if (effectiveScope === 'session') {
          if (selectedSession && ownerSid && ownerSid === selectedSession.session_id) {
            state = 'mine';
          } else {
            state = 'other';
          }
        } else if (project) {
          state = belongs(ownerSid) ? 'mine' : 'other';
        } else if (effectiveScope === 'workspace' && effectiveWorkspace) {
          if (ownerWs && normPathLower(ownerWs) === normPathLower(effectiveWorkspace)) {
            state = 'mine';
          } else if (ownerSid || ownerWs) {
            state = 'other';
          }
        }
        jobOwnership = {
          state,
          owner_session_id: ownerSid,
          owner_workspace: ownerWs,
          owner_workspace_label: ownerWsLabel,
          owner_title: ownerTitle,
          owner_label: ownerLabel,
        };
      }

      // Scoped last error
      let scopedLastError = status.last_error || null;
      if (effectiveScope === 'session') {
        scopedLastError = selectedSession ? (selectedSession.last_error || null) : null;
      } else if (project) {
        scopedLastError = members.find(s => s.last_error)?.last_error || null;
      } else if (effectiveScope === 'workspace' && effectiveWorkspace && scopedLastError) {
        const errWs = String(scopedLastError.workspace || '').trim();
        if (errWs && normPathLower(errWs) !== normPathLower(effectiveWorkspace)) {
          const wsNorm = normPathLower(effectiveWorkspace);
          const fallbackSesErr = sessions.find(
            (s) => s.workspace && normPathLower(s.workspace) === wsNorm && s.last_error
          );
          scopedLastError = fallbackSesErr ? fallbackSesErr.last_error : null;
        }
      }

      const failed = history.find(row => row.error);
      if (failed && (!scopedLastError || failed.timestamp > scopedLastError.timestamp)) {
        scopedLastError = { workflow: failed.workflow, message: failed.error, timestamp: failed.timestamp };
      }
      let idleRemainingSec = null;
      if (status.lease_active && status.last_activity_ts) {
        const elapsed = Date.now() / 1000 - Number(status.last_activity_ts);
        idleRemainingSec = Math.max(0, Math.round(Number(status.idle_timeout_sec || 180) - elapsed));
      }

      return {
        now: Date.now() / 1000,
        gpu: nvml.gpu,
        background_running: nvml.background_running,
        comfy,
        plugin_runtime: { panel: version, mcp: runningVersion(), guard },
        comfy_logs: comfyLogs,
        status,
        idle_remaining_sec: idleRemainingSec,
        gallery,
        history: history.map(row => ({ ...row, session_title: byId.get(row.session_id)?.title })),
        sessions,
        workspaces: knownWorkspaces,
        policy_info: {
          global_policy: globalPolicy,
          workspace_overrides: wsOverrides,
          session_overrides: sesOverrides,
          effective_policy: effectivePolicy,
          active_overrides: activeOverrides,
          has_overrides: Object.keys(activeOverrides).length > 0,
        },
        job_ownership: jobOwnership,
        scoped_last_error: scopedLastError,
        scope_info: {
          mode: effectiveScope,
          workspace: effectiveWorkspace,
          project_key: project?.project_key || selectedSession?.project_key,
          workspace_label: project?.label || selectedSession?.workspace_label || (effectiveWorkspace ? basename(effectiveWorkspace) || effectiveWorkspace : ''),
          host_workspace: hostWorkspace,
          session_id: selectedSession?.session_id || '',
          session_title: selectedSession?.title || selectedSession?.session_id || '',
          conversation_id: conversationId,
        },
      };
    } catch (err) {
      return new Response(JSON.stringify({ ok: false, error: String(err?.message || err) }), {
        status: 500,
        contentType: 'application/json',
      });
    }
  },
  'GET'
);

app.api(
  '/api/logs',
  async () => queryComfyLogs(250),
  'GET'
);

const THUMB_CACHE_DIR = join(DATA_DIR, 'thumb_cache');
const thumbInFlight = new Map();
let activeFfmpeg = 0;
const ffmpegWaiters = [];

function runFfmpegSlot(fn) {
  return new Promise((resolveSlot, rejectSlot) => {
    const start = () => {
      activeFfmpeg++;
      Promise.resolve()
        .then(fn)
        .then(resolveSlot, rejectSlot)
        .finally(() => {
          activeFfmpeg--;
          const next = ffmpegWaiters.shift();
          if (next) next();
        });
    };
    if (activeFfmpeg < 3) start();
    else ffmpegWaiters.push(start);
  });
}

async function getVideoThumbBuffer(filePath) {
  const realTarget = realpathSync(filePath);
  const st = statSync(realTarget);
  const hash = createHash('sha1')
    .update(`${realTarget}|${Math.floor(st.mtimeMs)}|${st.size}`)
    .digest('hex');
  mkdirSync(THUMB_CACHE_DIR, { recursive: true });
  const cachePath = join(THUMB_CACHE_DIR, `${hash}.jpg`);
  if (existsSync(cachePath)) {
    return readFileSync(cachePath);
  }
  if (thumbInFlight.has(hash)) {
    return thumbInFlight.get(hash);
  }
  const job = runFfmpegSlot(async () => {
    if (existsSync(cachePath)) return readFileSync(cachePath);
    const tmpOut = join(THUMB_CACHE_DIR, `${hash}.${process.pid}.${Date.now()}.tmp.jpg`);
    const tryExtract = async (seekSec) => {
      try {
        await execFileAsync(
          'ffmpeg',
          [
            '-hide_banner', '-loglevel', 'error', '-y',
            '-ss', String(seekSec),
            '-i', realTarget,
            '-frames:v', '1',
            '-vf', 'scale=480:-2',
            '-q:v', '4',
            tmpOut,
          ],
          { timeout: 12000, windowsHide: true }
        );
        return existsSync(tmpOut) && statSync(tmpOut).size > 0;
      } catch {
        return false;
      }
    };
    let ok = await tryExtract(0.5);
    if (!ok) ok = await tryExtract(0);
    if (!ok) {
      try { if (existsSync(tmpOut)) unlinkSync(tmpOut); } catch {}
      throw new Error('ffmpeg thumbnail extraction failed');
    }
    try {
      renameSync(tmpOut, cachePath);
    } catch {
      const buf = readFileSync(tmpOut);
      try { unlinkSync(tmpOut); } catch {}
      return buf;
    }
    return readFileSync(cachePath);
  }).finally(() => {
    thumbInFlight.delete(hash);
  });
  thumbInFlight.set(hash, job);
  return job;
}

function failure(error, status = 400) {
  return new Response(JSON.stringify({ ok: false, error }), { status, contentType: 'application/json' });
}

function mediaRoute(route, handler, method = 'GET') {
  app.api('/api/' + route, async data => {
    const file = data?.path;
    if (!visibleMedia.has(file) || !MIME_BY_EXT[extname(file).toLowerCase()]) return failure('文件不在当前画廊', 404);
    try {
      await preparePreview(file);
      if (!lstatSync(file).isFile() || !visibleMedia.has(file)) return failure('文件不可用', 404);
      return await handler(file, data);
    } catch (error) { return failure(error.message, 404); }
  }, method);
}
mediaRoute('prepare', () => ({ ok: true }));
mediaRoute('thumb', async file => new Response(await getVideoThumbBuffer(file), { contentType: 'image/jpeg' }));
mediaRoute('media', file => {
  if (statSync(file).size > 256 * 1024 ** 2) return failure('文件超出预览上限', 413);
  return new Response(readFileSync(file), { contentType: MIME_BY_EXT[extname(file).toLowerCase()] });
});
async function directoryOpus() {
  // App Paths also covers custom installations on a different drive from ComfyUI.
  try {
    const reg = join(process.env.SystemRoot, 'System32', 'reg.exe');
    const key = String.raw`HKLM\SOFTWARE\Microsoft\Windows\CurrentVersion\App Paths\dopus.exe`;
    const { stdout } = await execFileAsync(reg, ['query', key, '/ve'], { windowsHide: true, timeout: 2000 });
    const exe = stdout.match(/\bREG_SZ\s+"?(.+?\\dopus\.exe)"?\s*$/im)?.[1];
    if (exe) {
      const runtime = join(dirname(exe), 'dopusrt.exe');
      if (existsSync(runtime)) return runtime;
    }
  } catch { /* App Paths is optional. */ }
  return [process.env.ProgramFiles, process.env['ProgramFiles(x86)']].filter(Boolean)
    .map(dir => join(dir, 'GPSoftware', 'Directory Opus', 'dopusrt.exe')).find(p => existsSync(p));
}

mediaRoute('open', async (file, { mode }) => {
  const target = realpathSync(file);
  const folder = mode === 'dir';
  const path = folder ? dirname(target) : target;
  if (folder) {
    const dopus = await directoryOpus();
    if (dopus) {
      try {
        await execFileAsync(dopus, ['/acmd', 'Go', path, 'NEWTAB=findexisting', 'TOFRONT'], { timeout: 10000 });
        return { ok: true, path, handler: 'dopus' };
      } catch { /* Fall back to Explorer if Opus cannot accept the command. */ }
    }
  }
  try {
    const explorer = join(process.env.SystemRoot, 'explorer.exe');
    const child = spawn(explorer, [path], { detached: true, stdio: 'ignore', windowsHide: !folder });
    await once(child, 'spawn');
    child.unref();
    return { ok: true, path, handler: 'explorer' };
  } catch (error) { return failure(error.message, 502); }
}, 'POST');

let launchUntil = 0;
async function dispatchAction({ action }) {
  try {
    if (action === 'free') {
      const queue = await (await request('/queue')).json();
      if (queue.queue_running.length || queue.queue_pending.length) return failure('仍有任务在执行或排队，暂不释放显存。', 409);
      await request('/free', { unload_models: true, free_memory: true }, 5000);
      return { ok: true, action, message: '已清空 ComfyUI 显存' };
    }
    if (action !== 'start-comfy') return failure('不支持的操作');
    try {
      await request('/system_stats');
      return { ok: true, action, message: 'ComfyUI 已在运行中 (:' + port + ')' };
    } catch (error) { if (error.cause?.code !== 'ECONNREFUSED') throw error; }
    if (Date.now() < launchUntil) return failure('正在启动，请稍候');
    const script = comfyScript(comfyRoot);
    if (!script) return failure('未找到 ComfyUI 启动脚本，请设置 FORGE_COMFY_ROOT 为便携版目录或手动启动服务');
    const terminal = join(process.env.LOCALAPPDATA, 'Microsoft', 'WindowsApps', 'wt.exe');
    const cmd = join(process.env.SystemRoot, 'System32', 'cmd.exe');
    const child = spawn(terminal, ['-w', 'new', '-d', comfyRoot, cmd, '/d', '/k', '.\\' + script],
      { cwd: comfyRoot, detached: true, stdio: 'ignore' });
    await once(child, 'spawn');
    child.unref();
    launchUntil = Date.now() + 60000;
    return { ok: true, action, message: '已在独立 WT 窗口请求启动 ComfyUI' };
  } catch (error) { return failure(error.message, 502); }
}
app.api('/api/free-vram', () => dispatchAction({ action: 'free' }));
app.api('/api/start-comfy', () => dispatchAction({ action: 'start-comfy' }));
app.api('/api/action', dispatchAction);
app.api('/api/action', dispatchAction, 'POST');

await app.run();
