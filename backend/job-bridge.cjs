'use strict';
const net = require('node:net');
const fs = require('node:fs/promises');
const path = require('node:path');
const { randomUUID } = require('node:crypto');
const { createInterface } = require('node:readline');
const { once } = require('node:events');

const panels = new Set(['overview','files','file','diff','context','tree','job','agent','service','memo','changes','artifacts','monitor']);
const views = new Set(['status','gallery','history']);
function inside(root, file) {
  const relative = path.relative(root, file);
  return relative && !path.isAbsolute(relative) && relative !== '..' && !relative.startsWith('..' + path.sep);
}

// Construct the tab here. No caller-supplied target session, URL, tab key,
// shell command or unrecognized fields cross the renderer boundary.
async function workspaceTab(cwd, {panel, path: input, view}) {
  if (!panels.has(panel) || (view != null && panel !== 'monitor') || (input != null && panel !== 'file')) {
    throw Error('此操作不属于可用的工作区视图');
  }
  if (panel === 'monitor') {
    if (view != null && !views.has(view)) throw Error('未知的监视器视图');
    return {kind:panel, key:'monitor:local-comfyui:comfy_monitor', title:'ComfyUI Monitor',
      pluginId:'local-comfyui', sidecarId:'comfy_monitor', view:view || 'status'};
  }
  if (panel !== 'file') return {kind:panel};
  const rejected = '只能预览当前项目内已存在的本地文件';
  if (typeof input !== 'string' || !input || /^[\\/]{2}/.test(input) ||
      /[:\x00-\x1f]/.test(input.replace(/^[a-z]:[\\/]/i,'')) ||
      /(?:^|[\\/])(?:aux|nul|prn|con|com\d|lpt\d)(?:\.|[\\/]|$)/i.test(input)) throw Error(rejected);
  const file = path.resolve(cwd, input);
  if (!inside(cwd, file) || /^[\\/]{2}/.test(file)) throw Error(rejected);
  const [root, resolved] = await Promise.all([fs.realpath(cwd), fs.realpath(file)]).catch(() => { throw Error(rejected); });
  if (!inside(root, resolved) || !(await fs.stat(resolved).catch(() => null))?.isFile()) throw Error(rejected);
  return {kind:'file', path:resolved, title:path.basename(resolved)};
}

module.exports = async function(worker, broadcast, recordContext) {
  const pipe = `\\\\.\\pipe\\forge-jobs-${randomUUID()}`;
  const waiting = new Map(), panelsWaiting = new Map();
  let connection, seq = 0, records = [], recordsSid;
  let previous = new Map();

  function detach() {
    connection?.destroy();
    connection = null;
    for (const req of waiting.values()) req.reject(Error('任务通道已关闭'));
    for (const req of panelsWaiting.values()) clearTimeout(req.timer);
    panelsWaiting.clear();
  }
  function settlePanel({sid, requestId, error}) {
    const pending = panelsWaiting.get(requestId);
    if (!pending || sid !== pending.sid) return false;
    panelsWaiting.delete(requestId);
    clearTimeout(pending.timer);
    if (!connection?.writable) return false;
    // Do not return UI text, contents or paths from any session to the model.
    connection.write(JSON.stringify({type:'panelResult', request:pending.request, sid,
      error: sid !== worker.sid || worker.id !== pending.id ? '当前会话已切换' : error || undefined}) + '\n');
    return true;
  }
  async function openPanel(msg) {
    const {sid, request} = msg, id = worker.id, requestId = randomUUID();
    const timer = setTimeout(() => settlePanel({sid, requestId, error:'没有工作台确认已打开面板，请在 revar_forge 中切回当前会话'}), 6500);
    panelsWaiting.set(requestId, {id, sid, request, timer});
    try {
      if (sid !== worker.sid || worker.closing) throw Error('当前会话已切换');
      const tab = await workspaceTab(worker.cwd, msg);
      if (!panelsWaiting.has(requestId)) return;
      if (sid !== worker.sid || id !== worker.id || worker.closing) throw Error('当前会话已切换');
      if (tab.kind === 'monitor') tab.viewRequest = requestId;
      broadcast({type:'workspacePanel', id, sid, requestId, tab});
    } catch (error) { settlePanel({sid, requestId, error:error.message}); }
  }
  const server = net.createServer(socket => {
    detach();
    connection = socket;
    socket.on('error', () => socket.destroy());
    const reader = createInterface({input:socket, crlfDelay:Infinity});
    reader.on('error', () => socket.destroy());
    reader.on('line', line => {
      if (socket !== connection) return;
      let msg;
      try { msg = JSON.parse(line); } catch { return socket.destroy(); }
      if (msg?.type === 'panel' && Number.isSafeInteger(msg.request)) return void openPanel(msg);
      if((msg?.type==='fuse'||msg?.type==='chat'||msg?.type==='schedule') && Number.isSafeInteger(msg.request)) {
        const respond=fields=>{if(connection===socket&&socket.writable)socket.write(JSON.stringify({type:'panelResult',request:msg.request,sid:msg.sid,...fields})+'\n')};
        const handle=msg.type==='schedule'?worker.scheduleRequest:msg.type==='chat'?worker.chatRequest:worker.fuseRequest;
        if(worker.closing||msg.sid!==worker.sid||!handle)return respond({error:'当前会话不支持此操作'});
        Promise.resolve().then(()=>handle(msg.payload,msg.sid)).then(value=>respond({value}),e=>respond({error:e.message}));
        return;
      }
      if (msg?.type === 'childEffort') {
        if (msg.selection) worker.childLevels.set(msg.id,msg.selection.level);
        else worker.childLevels.delete(msg.id);
        return;
      }
      // Request bodies are private to this pipe and the conversation store.
      // Never forward them on the renderer event stream or model RPC channel.
      if (msg?.type === 'compactionIdentity' || msg?.type === 'compactionContext') {
        if (msg.sid && msg.sid === worker.sid) recordContext?.(worker.id, msg);
        return;
      }
      if (msg?.type === 'compression' && msg.sid === worker.sid) {
        if (worker.compactQueue) worker.compactQueue.operation = msg.operation;
        broadcast({type:'rpc',id:worker.id,frame:{type:'compaction_progress',stage:msg.stage,tokensBefore:msg.tokensBefore}});
        return;
      }
      if (msg?.seq) {
        const req = waiting.get(msg.seq);
        if (!req) return;
        if (req.sid !== msg.sid || req.sid !== worker.sid) req.reject(Error('当前会话已切换'));
        else if (msg.started && req.started) req.started(msg.started);
        else if (msg.error) req.reject(Error(msg.error));
        else req.resolve(msg.value);
        return;
      }
      if (!Array.isArray(msg?.jobs) || msg.sid !== worker.sid) return;
      const sameSession = recordsSid === msg.sid;
      recordsSid = msg.sid;
      records = msg.jobs.map(job => ({jobId:job.id, title:job.intent || job.label || job.id,
        status:job.status==='failed'&&worker.fuseCancelled?.has(job.id)?'aborted':job.status,
        percent:job.completionPercent, native:true}));
      const current = new Map(), changed = [];
      for (const {jobId, title, status} of records) {
        current.set(jobId, status);
        if (sameSession && previous.get(jobId) !== status) changed.push({jobId, title, status});
      }
      previous = current;
      if (changed.length) worker.onFuseJobsChanged?.();
      broadcast({type:'jobs', id:worker.id, fuseQuiet:worker.fuseQuiet, changed});
    });
    socket.once('close', () => { if (socket === connection) detach(); });
    worker.onCatalogReady?.();
  });
  server.listen(pipe);
  await once(server, 'listening');

  async function request(type, id, started = undefined) {
    if (!connection?.writable) throw Error('OMP 会话通道尚未连接');
    const pending = Promise.withResolvers(), n = ++seq, sid = worker.sid;
    waiting.set(n, {sid, ...pending, started});
    const timeout = type === 'jobOutput' ? '读取后台任务输出超时' :
      type === 'childQueue' ? '未收到子代理队列回执，请先核对队列和聊天记录，勿重复发送' :
      type === 'chatReply' ? '无法确认回送结果已送达，请凭回执查询' :
      type === 'chatMessage' ? '无法确认消息已送达，请核对目标，勿重复发送' : type === 'catalog' ? '等待 OMP 模型目录超时' : type === 'cancel' ? '等待任务停止超时' : '读取上下文统计超时';
    // Task approval and execution can outlive an individual status/wait call.
    // The session pipe owns the pending request and rejects it on disconnect.
    const timer = type === 'chatTask' ? undefined : setTimeout(() => pending.reject(Error(type==='generateTitle'?'等待命名模型超时':timeout)), type === 'mcpSnapshot' ? 1500 : type === 'generateTitle' ? 26000 : type === 'cancel' ? 5000 : 15000);
    try {
      connection.write(JSON.stringify({type, seq:n, id, sid}) + '\n');
      return await pending.promise;
    } finally { waiting.delete(n); clearTimeout(timer); }
  }
  return {
    pipe,
    panelResult({sid, requestId, error}) {
      return settlePanel({sid, requestId, error:error ? '当前面板不可用，请确认已在活动会话中启用相应界面' : undefined});
    },
    list() { return recordsSid === worker.sid ? records : []; },
    async output(jobId,revision) {
      const record = recordsSid === worker.sid && records.find(job=>job.jobId === jobId);
      const value = await request('jobOutput',{jobId,revision});
      if (!value) return record ? {...record,text:'',unavailable:'任务输出已释放'} : null;
      if (!value.unchanged && record) {
        value.percent = record.percent;
        if (record.status === 'aborted') value.status = 'aborted';
      }
      return value;
    },
    close() { detach(); server.close(); },
    contextBreakdown() { return request('contextBreakdown'); },
    get connected() { return !!connection?.writable; },
    catalog(options) { return request('catalog', options); },
    effort(level) { return request('effort', {level}); },
    recoveryFragments(keys) { return request('recoveryFragments',keys); },
    recoveryCheckpoint(timestamp) { return request('recoveryCheckpoint',timestamp); },
    inject(text) { return request('inject', text); },
    mcpSnapshot() { return request('mcpSnapshot'); },
    prepareCompact() { return request('prepareCompact'); },
    clearCompactPreparation() {
      if (connection?.writable) connection.write(JSON.stringify({type:'prepareCompact', id:'clear', sid:worker.sid}) + '\n');
    },
    compactLeaf() { return request('compactLeaf'); },
    compactionExcerpt(entryId) { return request('compactionExcerpt',entryId); },
    stopCompaction(id) { return request('stopCompaction',id); },
    fuseActivity() { return request('fuseActivity'); },
    report(items) { return request('fuseReport', items); },
    childQueue(item) { return request('childQueue', item); },
    chatMessage(item) { return request('chatMessage', item); },
    wakeSchedule(item) { return request('wakeSchedule', item); },
    chatTask(item,started) { return request('chatTask', item, started); },
    chatReply(item) { return request('chatReply', item); },
    generateTitle(item) { return request('generateTitle',item); },
    cancelTitle() { return request('cancelTitle'); },
    applyTitle(name) { return request('applyTitle',name); },
    async cancel(id) {
      if (recordsSid !== worker.sid || !records.some(job => job.jobId === id && job.status === 'running')) throw Error('未找到正在运行的后台任务');
      if (!await request('cancel', id)) throw Error('任务已结束或不属于本会话');
    }
  };
};
