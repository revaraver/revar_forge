'use strict';
const fs = require('node:fs');
const path = require('node:path');
const http = require('node:http');
const { execFile, spawn } = require('node:child_process');
const { once } = require('node:events');
const { promisify, stripVTControlCharacters } = require('node:util');
const { snapshot, library, tail, data, local, text, comfyRoot, comfyPort } = require('./monitor-library.cjs');
const { discover, pluginScope, pluginRoots } = require('./plugin-catalog.cjs');
const { directFile, managedPlugin } = require('./plugins.cjs');
const run = promisify(execFile);
const endpoint = () => 'http://127.0.0.1:' + comfyPort();
function logFile() {
  const root = comfyRoot();
  return root && path.join(root, 'ComfyUI', 'user', 'comfyui.log');
}
const forgeNative = new Map([
  ['local-comfyui/comfy_monitor','monitor'], ['desktop-context/context','context']
]);
const native = new Map([
  ['agy-capsule/agy_capsule','context'], ['fork-clone/fork_panel','tree'],
  ['workspace-plugin-manager/manager','monitor']
]);

// Inspect manifests only. Dynamic entry points run in a separate Node process.
function describe(plugin, panel) {
  const key = `${plugin.id}/${panel.id}`;
  if (plugin.source === 'builtin' && plugin.nativeMemo && panel.id === 'memo_panel') {
    return {pluginId:plugin.id, sidecarId:panel.id, title:panel.title, kind:'memo', enabled:plugin.panel,
      supported:true, sourcePath:plugin.path, paths:plugin.paths, reason:'', description:''};
  }
  const managed = forgeNative.has(key) && managedPlugin(plugin) && forgeNative.get(key);
  const kind = managed || (!plugin.independent && native.get(key));
  const result = {pluginId:plugin.id, sidecarId:panel.id, kind:kind || 'monitor', title:panel.title || panel.id,
    sourcePath:plugin.path, paths:plugin.paths, enabled:plugin.panel, supported:false, reason:'', description:''};
  try {
    const manifestPath = path.join(panel.path, 'sidecar.json');
    const packaged = plugin.source === 'installed' || plugin.source === 'forge';
    if (packaged && (!directFile(path.join(plugin.path, 'plugin.json')) || !directFile(manifestPath))) throw Error('面板清单不能通过链接加载');
    const manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8').replace(/^\uFEFF/, ''));
    result.description = text(manifest.description);
    if (manifest.has_web_ui === false) result.reason = '该插件没有声明可显示的界面';
    else if ((!kind || plugin.id === 'local-comfyui') && (manifest.command || (!managed && manifest.args?.length))) {
      const [script,...args] = manifest.args || [];
      if (!/^node(?:\.exe)?$/i.test(manifest.command) || !/\.[cm]?js$/i.test(script) || args.some(a=>typeof a!=='string')) throw Error('需要 Node.js SidecarApp 入口');
      const base=fs.realpathSync(panel.path),file=fs.realpathSync(path.resolve(base,script));
      const rel=path.relative(base,file);
      if(path.isAbsolute(rel)||rel.startsWith('..')||!fs.statSync(file).isFile()||(packaged&&!directFile(path.resolve(base,script))))throw Error('入口文件必须在面板目录内');
      const views=(manifest.ui_config?.views || []).filter(v=>/^\/(?!\/)/.test(v.path)&&!/[\\?#]/.test(v.path)).map(v=>({path:v.path,title:v.title||result.title}));
      if(!views.length)views.push({path:'/',title:result.title});
      Object.assign(result,{kind:'sidecar',supported:true,dynamic:true,file,args,views,restart:manifest.restart_policy==='always'});
    } else if (kind) {
      result.supported = true;
      if (plugin.id === 'workspace-plugin-manager') result.settings = true;
      if (plugin.id === 'fork-clone') result.reason = '使用 revar_forge 对话分支面板，仅可操作当前 OMP 对话。';
      if (kind === 'context') result.reason = '使用 OMP 原生上下文统计，需连接可用的 OMP 会话。';
    } else {
      const entry = manifest.ui_config?.views?.[0]?.path || '/';
      const base = fs.realpathSync(panel.path);
      const relative = entry === '/' ? 'index.html' : entry.replace(/^\//,'');
      if (path.isAbsolute(relative) || /[:\\]/.test(relative) || relative.split('/').includes('..') || !/\.html?$/i.test(relative)) throw Error('需要插件目录下的本地 HTML 文件');
      const file = fs.realpathSync(path.join(base,relative));
      const sub = path.relative(base, file);
      if (path.isAbsolute(sub) || sub.startsWith('..') || !/\.html?$/i.test(file)) throw Error('页面不在插件目录中');
      const stat = fs.statSync(file);
      if (!stat.isFile() || stat.size > 1024 * 1024) throw Error('静态面板仅支持不超过 1 MiB 的 HTML');
      result.supported = true;
      result.staticFile = file;
    }
  } catch (error) { result.reason = `面板读取失败 · ${error.message}`; }
  if (managed === 'monitor' && result.supported) {
    result.tools=['comfy_','local-comfyui-agent_comfy_','mcp__local-comfyui-agent_comfy__','mcp__comfy__','mcp_comfy_','mcp__local-comfyui-agent__comfy_'];
  }
  return result;
}
function sidecars({cwd, projectId, config, dataDir, id, sid, scope}) {
  const plugins = discover({cwd,projectId,config,dataDir,id:sid||id,scope});
  return plugins.flatMap(plugin => (plugin.panels || []).map(panel => describe(plugin,panel)));
}

// No user-supplied URL or HTTP arguments reach the loopback service. Do not
// follow redirects, expose workflow payloads, or retain the raw queue/log body.
function request(route, body) {
  return new Promise((resolve,reject) => {
    const payload = body && JSON.stringify(body);
    const req = http.request(endpoint() + route, {
      method:payload ? 'POST' : 'GET', signal:AbortSignal.timeout(payload ? 6000 : 2200),
      headers:payload ? {'Content-Type':'application/json','Content-Length':Buffer.byteLength(payload)} : {}
    }, res => {
      if (res.statusCode < 200 || res.statusCode >= 300) {
        res.destroy(); reject(Error(`ComfyUI ${route} · HTTP ${res.statusCode}`)); return;
      }
      let size = 0, raw = '';
      res.setEncoding('utf8');
      res.on('error',reject);
      res.on('data', chunk => {
        size += chunk.length;
        if (size > 8 * 1024 * 1024) res.destroy(Error(`ComfyUI ${route} 响应过大`));
        else raw += chunk;
      });
      res.on('end', () => {
        try { resolve(payload ? null : JSON.parse(raw)); }
        catch { reject(Error(`ComfyUI ${route} 返回了无效数据`)); }
      });
    });
    req.on('error', reject);
    req.end(payload);
  });
}
async function queue() {
  const value = await request('/queue');
  if (!Array.isArray(value?.queue_running) || !Array.isArray(value.queue_pending)) throw Error('无法识别本机服务的队列响应');
  return {running:value.queue_running.length, pending:value.queue_pending.length};
}
async function logs() {
  let output, source = '服务实时日志', warning;
  try {
    const result = await request('/internal/logs/raw');
    if (!Array.isArray(result?.entries)) throw Error('日志格式不可用');
    output = result.entries.slice(-500).map(entry => text(entry?.m)).join('');
  } catch (error) {
    source = '本地日志文件';
    warning = error.message;
    const file = logFile();
    if (!file) return {source:'日志不可用', warning, output:''};
    try { output = await tail(file, 65536); }
    catch (fileError) { return {source:'日志不可用', warning:`${warning} · ${fileError.message}`, output:''}; }
  }
  return {source, warning, output:stripVTControlCharacters(output.slice(-65536)).trimEnd().split(/[\r\n]+/).slice(-250).join('\n')};
}
// The compact monitor reads data only. Plugin modules belong to the panel worker.
function monitorSettings(dir) {
  const file = path.join(dir, 'sidecars', 'comfy.local');
  if (!directFile(file)) return {};
  const settings = JSON.parse(fs.readFileSync(file, 'utf8'));
  if (!settings || typeof settings !== 'object' || Array.isArray(settings)) throw Error('comfy.local 必须是 JSON 对象');
  return settings;
}
function launchScript(dir, root) {
  if (!root) return;
  const { launchScript: name } = monitorSettings(dir);
  if (name !== undefined) {
    if (typeof name !== 'string' || !/^[\w.-]+\.(bat|cmd)$/i.test(name)) throw Error('comfy.local 的 launchScript 必须是安装目录内的批处理文件名');
    if (directFile(path.join(root, name))) return name;
  }
  if (directFile(path.join(root, 'run_nvidia_gpu.bat'))) return 'run_nvidia_gpu.bat';
}
async function backgroundRunning(dir, smi, options) {
  if (comfyPort() !== 8188 || process.env.FORGE_COMFY_GUARD === '0') return null;
  const { guardDir, backgroundProcess } = monitorSettings(dir);
  if (!backgroundProcess) return null;
  if (process.env.FORGE_COMFY_GUARD !== '1') {
    if (process.platform !== 'win32' || guardDir === undefined) return null;
    if (typeof guardDir !== 'string' || !/^[a-z]:[\\/]/i.test(guardDir)) throw Error('comfy.local 的 guardDir 必须是本机目录的绝对路径');
    if (!fs.statSync(guardDir, { throwIfNoEntry:false })?.isDirectory()) return null;
  }
  const { stdout } = await run(smi, ['--query-compute-apps=process_name', '--format=csv,noheader'], options);
  const name = backgroundProcess.toLowerCase();
  return stdout.split(/\r?\n/).some(line => path.win32.basename(line.trim()).toLowerCase() === name);
}
async function gpu(dir) {
  const smi = path.join(process.env.SystemRoot || 'C:\\Windows','System32','nvidia-smi.exe');
  const options = {timeout:4000,windowsHide:true,maxBuffer:256*1024};
  const [device, processes] = await Promise.allSettled([
    run(smi,['--query-gpu=name,utilization.gpu,memory.used,memory.total,power.draw,power.limit,temperature.gpu,clocks.mem','--format=csv,noheader,nounits'],options),
    backgroundRunning(dir, smi, options)
  ]);
  const warnings = [];
  if (device.status === 'rejected') warnings.push('GPU 读数 · ' + device.reason.message);
  if (processes.status === 'rejected') warnings.push('后台 GPU 进程 · ' + processes.reason.message);
  const [name, ...numbers] = device.value?.stdout.trim().split(/\r?\n/)[0].split(/,\s*/) || [];
  const [percent,used,total,power,limit,temperature,clock] = numbers.map(value => Number.isFinite(+value) ? +value : null);
  return {name,percent,used,total,power,limit,temperature,clock,warnings,
    backgroundRunning:processes.value ?? null};
}

module.exports = function({dataDir,call}) {
  let device, deviceDir, deviceExpires = 0, launchUntil = 0, actionPending = false;
  function monitor(params) {
    const {pluginId,sidecarId,sid,id,cwd,projectId} = params;
    if (pluginId !== 'local-comfyui' || sidecarId !== 'comfy_monitor') throw Error('此面板不支持 ComfyUI 操作');
    const {grant,paths,config} = pluginScope({dataDir,id:sid||id,cwd,projectId});
    // Polls must recheck the persisted grant without scanning unrelated plugin resources.
    const dir = config.plugins?.[pluginId]?.path;
    const panel = dir && path.join(dir, 'sidecars', sidecarId, 'sidecar.json');
    if (!dir || grant(pluginId,'panel') !== true ||
        !Object.values(pluginRoots(dataDir)).some(root => !path.relative(path.join(root,pluginId),dir)) ||
        !directFile(panel) || !directFile(path.join(dir,'plugin.json')) ||
        JSON.parse(fs.readFileSync(path.join(dir,'plugin.json'),'utf8').replace(/^\uFEFF/, '')).name !== pluginId) {
      throw Error('面板已停用，请在插件管理中确认来源并启用界面。');
    }
    const manifest = JSON.parse(fs.readFileSync(panel,'utf8').replace(/^\uFEFF/, ''));
    if (manifest.has_web_ui === false || !(manifest.has_web_ui || manifest.ui_config?.views?.length)) throw Error('该插件没有声明可显示的界面');
    // Match the workspace seen by ComfyUI. Artifact lookups still use the real project.
    return {...params,cwd:paths.work||cwd,dir};
  }
  return {
    sidecars(params = {}) { return sidecars({...params,dataDir}); },
    sidecarOpen(params) {
      const {id,sid,cwd,projectId} = params;
      const entry = sidecars({id,sid,cwd,projectId,dataDir}).find(item => item.pluginId === params.pluginId && item.sidecarId === params.sidecarId);
      if (!entry) throw Error('未找到此面板，请检查插件来源并重新载入。');
      if (!entry.enabled) throw Error('请先在插件管理中确认来源并启用此面板。');
      if (!entry.supported) throw Error(entry.reason);
      if (entry.staticFile) return {...entry, html:fs.readFileSync(entry.staticFile, 'utf8')};
      // Dynamic views use panelStart. The explicit compact Monitor uses sidecarOpen.
      if (entry.dynamic && entry.tools) entry.kind = 'monitor';
      if (entry.settings || entry.kind !== 'monitor') return entry;
      return {...entry, data, endpoint:endpoint(), logFile:logFile()};
    },
    async monitorState(params) {
      const target = monitor(params);
      if (!device || deviceDir !== target.dir || Date.now() >= deviceExpires) {
        deviceDir = target.dir;
        deviceExpires = Infinity;
        device = gpu(target.dir).finally(() => { deviceExpires = Date.now() + 2400; });
      }
      const [state, hardware, service, log] = await Promise.all([
        snapshot(target), device, queue().catch(error => ({error:error.message})), params.logs ? logs() : null
      ]);
      const {status,session,settings,matches,diagnostics} = state;
      const now = Date.now(), job = status.active_job, error = session.last_error || status.last_error;
      const active = job && matches(job) ? {
        workflow:text(job.workflow), node:text(job.current_node_title) || String(job.current_node ?? ''),
        step:Number(job.step) || 0, max:Number(job.max_steps) || 0, started:Number(job.started_at) || 0,
        sampled:Number(job.sampling_started_at) || 0, sessionId:text(job.session_id)
      } : null;
      return {now, hardware, service, log, settings, active, other:!!job && !active,
        error:error && (session.last_error || matches(error)) ? text(error.message) : '',
        lease:status.lease_active ? {holder:text(status.lease_holder) || 'ComfyUI',
          seconds:status.last_activity_ts ? Math.max(0,Math.round(+status.last_activity_ts + Number(status.idle_timeout_sec || 180) - now/1000)) : null} : null,
        diagnostics:[...diagnostics,...hardware.warnings,service.error,log?.warning].filter(Boolean)};
    },
    async monitorLibrary(params) {
      const target = monitor(params);
      const artifacts = params.sid && local(params.cwd) && params.scope !== 'all'
        ? await call('artifacts',{id:params.id, sid:params.sid, cwd:params.cwd, scope:'session'}) : [];
      return library(target,artifacts);
    },
    async monitorAction(params) {
      const target = monitor(params);
      if (params.confirmed !== true || !['start','free'].includes(params.action)) throw Error('需要在监视器中确认操作');
      if (actionPending) throw Error('请等待上次操作完成');
      actionPending = true;
      try {
        if (params.action === 'free') {
          const [current, {status}] = await Promise.all([queue(),snapshot(target)]);
          if (current.running || current.pending || status.active_job) throw Error('仍有任务在执行或排队，暂不释放显存。');
          await request('/free', {unload_models:true,free_memory:true});
          return 'ComfyUI 已接收释放显存请求';
        }
        try { await queue(); return 'ComfyUI 已在运行'; }
        catch (error) { if (error.code !== 'ECONNREFUSED') throw error; }
        if (Date.now() < launchUntil) throw Error('已发送启动请求，请稍候再查看服务状态。');
        const root = comfyRoot();
        const script = launchScript(target.dir, root);
        if (!script) throw Error('未找到 ComfyUI 启动脚本，请设置 FORGE_COMFY_ROOT 为便携版目录或手动启动服务');
        const terminal = path.join(process.env.LOCALAPPDATA,'Microsoft','WindowsApps','wt.exe');
        const child = spawn(terminal,['-w','new','-d',root, path.join(process.env.SystemRoot,'System32','cmd.exe'),'/d','/k','.\\'+script],{cwd:root,detached:true,stdio:'ignore'});
        await once(child,'spawn');
        child.unref();
        launchUntil = Date.now() + 60000;
        return '已请求 Windows 终端启动 ComfyUI，服务就绪后将自动更新。';
      } finally { actionPending = false; }
    }
  };
};
