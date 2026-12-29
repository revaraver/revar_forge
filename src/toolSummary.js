import { thinkingText } from './ompMessage.js'

const chatActions = {
  create: '新建对话', send: '发送消息', steer: '引导对话', dispatch: '直派子代理',
  status: '查询回复', wait: '等待回复', history: '读取历史', topic: '话题组'
}
const operations = {
  read: ['分析', '查看文件'], edit: ['编辑', '编辑文件'], write: ['写入', '写入文件'],
  forge_audio_read: ['读取', '读取音频片段'], forge_video_read: ['读取', '读取视频片段'],
  apply_patch: ['编辑', '编辑文件'], fuse_deliver: ['交付', '交付文件'],
  grep: ['搜索', '搜索代码'], find: ['查找', '查找代码'], glob: ['查找', '查找文件'],
  bash: ['运行', '执行命令'], exec: ['运行', '执行命令'], shell: ['运行', '执行命令'], powershell: ['运行', '执行命令'],
  eval: ['运行', '运行脚本'], task: ['启动', '启动子代理'], subagent: ['启动', '启动子代理'],
  fuse_dispatch: ['派发', '派发子代理'], fuse_control: ['管理', '管理子代理'], fuse_workers: ['查询', '查看子代理'], fuse_cancel_worker: ['停止', '停止子代理'],
  wait: ['等待', '等待任务'], todo: ['更新', '更新待办'], todo_write: ['更新', '更新待办'], web_search: ['搜索', '搜索网页'],
  steer_subagent: ['引导', '引导子代理'], cancel_subagent: ['停止', '停止子代理'],
  forge_workspace: ['打开', '打开工作区'], ask: ['请求', '请求确认']
}

function lineRange(op, args) {
  if (!args || typeof args !== 'object') return ''
  const start = Number(args.startLine ?? args.start_line ?? (op === 'read' ? args.offset : NaN) ?? args.from)
  const end = Number(args.endLine ?? args.end_line ?? args.to)
  const limit = op === 'read' ? Number(args.limit) : NaN
  if (Number.isFinite(start) && start > 0) {
    if (Number.isFinite(end) && end >= start) return `#L${start}-${end}`
    if (Number.isFinite(limit) && limit > 0) return `#L${start}-${start + limit - 1}`
    return `#L${start}`
  }
  if (Number.isFinite(limit) && limit > 0) return `#L1-${limit}`
  return ''
}
const firstLine = text => typeof text === 'string' ? text.trim().split('\n',1)[0].slice(0,180) : ''
function splitPathRange(raw) {
  if (typeof raw !== 'string') return { path: '', range: '' }
  const trimmed = raw.trim()
  const match = /^(.*\.[a-zA-Z0-9_-]+):(\d+)(?:-(\d+))?$/.exec(trimmed)
  if (!match) return { path: trimmed, range: '' }
  const [, path, start, end] = match
  return { path, range: end ? `#L${start}-${end}` : `#L${start}` }
}

const fileBadges = {
  ts: ['TS', 'ts'], mts: ['TS', 'ts'], cts: ['TS', 'ts'],
  tsx: ['⚛', 'jsx'], jsx: ['⚛', 'jsx'],
  js: ['JS', 'js'], mjs: ['JS', 'js'], cjs: ['JS', 'js'],
  json: ['{}', 'json'], jsonc: ['{}', 'json'], jsonl: ['{}', 'json'],
  css: ['{}', 'css'], scss: ['{}', 'css'], html: ['<>', 'html'],
  py: ['PY', 'py'], md: ['MD', 'md'], yml: ['YML', 'yml'], yaml: ['YML', 'yml'],
  sh: ['SH', 'sh'], bash: ['SH', 'sh'], cmd: ['CMD', 'sh'], bat: ['BAT', 'sh'], ps1: ['PS', 'sh'],
  ahk: ['AHK', 'ahk'], rs: ['RS', 'rs'], go: ['GO', 'go'], c: ['C', 'c'], cpp: ['C++', 'c'], cu: ['CU', 'c']
}
export function fileBadge(name) {
  if (typeof name !== 'string') return null
  const dot = name.lastIndexOf('.')
  if (dot <= 0) return null
  return fileBadges[name.slice(dot + 1).toLowerCase()] || null
}

function formatIntent(raw) {
  const line = firstLine(raw)
  if (!line) return ''
  // Spotlight / OMP intents may use "Brief label: long detail...". Keep the concise label when long.
  const colon = line.indexOf(':')
  if (colon > 2 && colon <= 56 && line.length > 64) return line.slice(0, colon).trim()
  return line
}

function summarizeShellCommand(raw) {
  let line = firstLine(raw)
  if (!line) return ''
  // Strip leading simple variable assignments like `f="C:/long/path"; actual_cmd`
  // so repeated inspection commands in historical logs don't look identical.
  for (let i = 0; i < 3; i++) {
    const m = /^(?:export\s+)?[A-Za-z_]\w*=(?:"[^"]*"|'[^']*'|[^\s;&|]+)\s*(?:;|&&)\s*(.+)$/.exec(line)
    if (!m || !m[1].trim()) break
    line = m[1].trim()
  }
  return line
}

export function formatWorkedFor(ms) {
  if (!Number.isFinite(ms) || ms < 0) return ''
  if (ms < 1000) return `${Math.round(ms)}ms`
  const sec = Math.round(ms / 1000)
  if (sec < 60) return `${sec}s`
  const min = Math.floor(sec / 60)
  const rem = sec % 60
  if (min < 60) return rem ? `${min}m ${rem}s` : `${min}m`
  const hr = Math.floor(min / 60)
  const remMin = min % 60
  return remMin ? `${hr}h ${remMin}m` : `${hr}h`
}
// OMP can leave arguments at the first parseable prefix until toolcall_end.
// partialArgs already contains the entire wire prefix, not just the last delta.
// Only use it for display. Never feed an incomplete object back into execution.
export function toolArgumentText(call, execution, live) {
  const args = execution?.args ?? call?.arguments
  const partial = live && !execution?.args && typeof call?.partialArgs === 'string' && call.partialArgs
  const text = partial || (args && Object.keys(args).length ? JSON.stringify(args, null, 2) : '')
  // Show line breaks in scripts as they arrive. Leave escaped backslashes (e.g.
  // a Windows path containing a literal backslash followed by n) untouched.
  return text.replace(/\\\\|\\r\\n|\\n/g, escape => escape === '\\\\' ? escape : '\n')
}

const lineCount = text => {
  if (typeof text !== 'string' || !text.length) return 0
  return text.replace(/\r\n/g, '\n').replace(/\n$/, '').split('\n').length
}

function diffFromUnified(text) {
  if (typeof text !== 'string' || !text) return null
  let additions = 0, deletions = 0
  for (const line of text.split(/\r?\n/)) {
    if (!line) continue
    if (line[0] === '+' && !line.startsWith('+++')) additions++
    else if (line[0] === '-' && !line.startsWith('---')) deletions++
  }
  return additions || deletions ? { additions, deletions } : null
}

function diffFromArgs(op, args) {
  if (!args || typeof args !== 'object') return null
  if (op === 'write' || op === 'fuse_deliver') {
    const body = typeof args.content === 'string' ? args.content : typeof args.text === 'string' ? args.text : ''
    const n = lineCount(body)
    return n > 0 ? { additions: n, deletions: 0 } : null
  }
  if (op !== 'edit' && op !== 'patch' && op !== 'apply_patch') return null
  const rawPatch = typeof args.input === 'string' && args.input ? args.input
    : typeof args.patch === 'string' && args.patch ? args.patch : ''
  if (rawPatch) {
    if (/^\*\*\* (?:Begin Patch|Update File|Add File|Delete File)/m.test(rawPatch) || /^@@\s*-\d+/m.test(rawPatch)) {
      return diffFromUnified(rawPatch)
    }
    let additions = 0, deletions = 0, mode = ''
    for (const line of rawPatch.split(/\r?\n/)) {
      if (line.startsWith('@@:')) {
        const tag = line.slice(3).trim().split(/\s+/)[0]
        mode = tag === 'find' || tag === 'del' || tag === 'delete' ? 'del'
          : tag === 'rep' || tag === 'replace' || tag === 'after' || tag === 'before' || tag === 'add' || tag === 'create' ? 'add' : ''
        continue
      }
      if (mode === 'add') additions++
      else if (mode === 'del') deletions++
    }
    return additions || deletions ? { additions, deletions } : null
  }
  const pairs = Array.isArray(args.edits) ? args.edits : Array.isArray(args.hunks) ? args.hunks : [args]
  let additions = 0, deletions = 0
  for (const item of pairs) {
    if (!item || typeof item !== 'object') continue
    const oldText = item.old_text ?? item.oldText ?? item.old_string ?? item.target
    const newText = item.new_text ?? item.newText ?? item.new_string ?? item.replacement ?? item.create
    if (typeof oldText === 'string' || typeof newText === 'string') {
      deletions += lineCount(oldText)
      additions += lineCount(newText)
    }
  }
  return additions || deletions ? { additions, deletions } : null
}

export function diffStats(op, args, result) {
  const details = result && typeof result === 'object' ? result.details || result : null
  if (details && typeof details === 'object') {
    if (Number.isFinite(details.additions) || Number.isFinite(details.deletions)) {
      const additions = Math.max(0, Number(details.additions) || 0)
      const deletions = Math.max(0, Number(details.deletions) || 0)
      if (additions || deletions) return { additions, deletions }
    }
    const fromDiff = diffFromUnified(details.diff)
    if (fromDiff) return fromDiff
    if (details.op === 'create' || details.op === 'add') {
      const n = lineCount(details.newText ?? args?.content)
      if (n > 0) return { additions: n, deletions: 0 }
    }
    if (details.op === 'delete') {
      const n = lineCount(details.oldText)
      if (n > 0) return { additions: 0, deletions: n }
    }
  }
  return diffFromArgs(op, args)
}

const splitLines = text => {
  if (typeof text !== 'string' || !text.length) return []
  return text.replace(/\r\n/g, '\n').replace(/\n$/, '').split('\n')
}

function computeLineDiff(oldText, newText) {
  const a = splitLines(oldText)
  const b = splitLines(newText)
  if (!a.length && !b.length) return []
  let pre = 0
  while (pre < a.length && pre < b.length && a[pre] === b[pre]) pre++
  let suf = 0
  while (suf < a.length - pre && suf < b.length - pre && a[a.length - 1 - suf] === b[b.length - 1 - suf]) suf++

  const rows = []
  const ctxPreStart = Math.max(0, pre - 2)
  if (ctxPreStart > 0) rows.push({ type: 'sep', text: '⋯' })
  for (let i = ctxPreStart; i < pre; i++) {
    rows.push({ type: 'ctx', oldNo: i + 1, newNo: i + 1, text: a[i] })
  }

  const midA = a.slice(pre, a.length - suf)
  const midB = b.slice(pre, b.length - suf)
  if (midA.length * midB.length <= 90000 && (midA.length + midB.length) > 0) {
    const m = midA.length, n = midB.length
    const dp = Array.from({ length: m + 1 }, () => new Int32Array(n + 1))
    for (let i = m - 1; i >= 0; i--) {
      for (let j = n - 1; j >= 0; j--) {
        dp[i][j] = midA[i] === midB[j] ? dp[i + 1][j + 1] + 1 : Math.max(dp[i + 1][j], dp[i][j + 1])
      }
    }
    let i = 0, j = 0
    while (i < m || j < n) {
      if (i < m && j < n && midA[i] === midB[j]) {
        rows.push({ type: 'ctx', oldNo: pre + i + 1, newNo: pre + j + 1, text: midA[i] })
        i++; j++
      } else if (j < n && (i === m || dp[i][j + 1] >= dp[i + 1][j])) {
        rows.push({ type: 'add', oldNo: null, newNo: pre + j + 1, text: midB[j] })
        j++
      } else {
        rows.push({ type: 'del', oldNo: pre + i + 1, newNo: null, text: midA[i] })
        i++
      }
    }
  } else {
    for (let i = 0; i < midA.length; i++) rows.push({ type: 'del', oldNo: pre + i + 1, newNo: null, text: midA[i] })
    for (let j = 0; j < midB.length; j++) rows.push({ type: 'add', oldNo: null, newNo: pre + j + 1, text: midB[j] })
  }

  const sufStartA = a.length - suf
  const sufStartB = b.length - suf
  const ctxSufLen = Math.min(suf, 2)
  for (let k = 0; k < ctxSufLen; k++) {
    rows.push({ type: 'ctx', oldNo: sufStartA + k + 1, newNo: sufStartB + k + 1, text: a[sufStartA + k] })
  }
  if (suf > ctxSufLen) rows.push({ type: 'sep', text: '⋯' })
  return rows
}

function parseRecordedDiff(text) {
  if (typeof text !== 'string' || !text.trim()) return []
  const rawLines = text.replace(/\r\n/g, '\n').replace(/\n$/, '').split('\n')
  const hunks = []
  let current = { header: '', lines: [] }
  let oldCursor = 1, newCursor = 1
  const flush = () => {
    if (current.lines.length) hunks.push(current)
    current = { header: '', lines: [] }
  }
  for (const line of rawLines) {
    if (/^(?:diff --git |index |--- |\+\+\+ |\*\*\* (?:Begin|End|Update|Add|Delete))/.test(line)) continue
    const hunkMatch = /^@@\s*-(\d+)(?:,\d+)?\s+\+(\d+)(?:,\d+)?\s*@@(.*)$/.exec(line)
    if (hunkMatch) {
      flush()
      oldCursor = Number(hunkMatch[1]) || 1
      newCursor = Number(hunkMatch[2]) || 1
      current.header = line
      continue
    }
    const pipeMatch = /^([ +-])(\d+)\|(.*)$/.exec(line)
    if (pipeMatch) {
      const [, sign, numStr, code] = pipeMatch
      const num = Number(numStr)
      if (sign === '+') current.lines.push({ type: 'add', oldNo: null, newNo: num, text: code })
      else if (sign === '-') current.lines.push({ type: 'del', oldNo: num, newNo: null, text: code })
      else current.lines.push({ type: 'ctx', oldNo: num, newNo: num, text: code })
      continue
    }
    if (/^\s*(?:\.\.\.|⋯)\s*$/.test(line)) {
      current.lines.push({ type: 'sep', text: '⋯' })
      continue
    }
    if (line[0] === '+') {
      current.lines.push({ type: 'add', oldNo: null, newNo: newCursor++, text: line.slice(1) })
    } else if (line[0] === '-') {
      current.lines.push({ type: 'del', oldNo: oldCursor++, newNo: null, text: line.slice(1) })
    } else if (line[0] === ' ') {
      current.lines.push({ type: 'ctx', oldNo: oldCursor++, newNo: newCursor++, text: line.slice(1) })
    } else if (line.length) {
      current.lines.push({ type: 'ctx', oldNo: null, newNo: null, text: line })
    }
  }
  flush()
  return hunks
}

export function extractDiffHunks(op, args = {}, result = null) {
  const details = result && typeof result === 'object' ? result.details || result : null
  const isNew = op === 'write' || op === 'fuse_deliver' || details?.op === 'create' || details?.op === 'add'
  if (typeof details?.diff === 'string' && details.diff.trim()) {
    const parsed = parseRecordedDiff(details.diff)
    if (parsed.length) return { hunks: parsed, isNew }
  }
  if (isNew) {
    const body = typeof details?.newText === 'string' ? details.newText
      : typeof args?.content === 'string' ? args.content
      : typeof args?.text === 'string' ? args.text : ''
    const lines = splitLines(body)
    if (lines.length) {
      return {
        isNew: true,
        hunks: [{
          header: `新建内容 · 共 ${lines.length} 行`,
          lines: lines.map((text, idx) => ({ type: 'add', oldNo: null, newNo: idx + 1, text }))
        }]
      }
    }
  }
  if (details?.op === 'delete' && typeof details?.oldText === 'string') {
    const lines = splitLines(details.oldText)
    if (lines.length) {
      return {
        isNew: false,
        hunks: [{
          header: `移除内容 · 共 ${lines.length} 行`,
          lines: lines.map((text, idx) => ({ type: 'del', oldNo: idx + 1, newNo: null, text }))
        }]
      }
    }
  }
  if ((op === 'edit' || op === 'patch' || op === 'apply_patch')) {
    const rawPatch = typeof args?.input === 'string' && args.input ? args.input
      : typeof args?.patch === 'string' && args.patch ? args.patch : ''
    if (rawPatch) {
      if (/^\*\*\* (?:Begin Patch|Update File|Add File|Delete File)/m.test(rawPatch) || /^@@\s*-\d+/m.test(rawPatch)) {
        const parsed = parseRecordedDiff(rawPatch)
        if (parsed.length) return { hunks: parsed, isNew: /^\*\*\* Add File/m.test(rawPatch) }
      }
      const hunks = []
      let mode = '', delBuf = [], addBuf = []
      const flushPair = () => {
        if (!delBuf.length && !addBuf.length) return
        const lines = computeLineDiff(delBuf.join('\n'), addBuf.join('\n'))
        if (lines.length) hunks.push({ header: hunks.length ? `修改块 #${hunks.length + 1}` : '', lines })
        delBuf = []
        addBuf = []
      }
      for (const line of rawPatch.split(/\r?\n/)) {
        if (line.startsWith('@@:')) {
          const tag = line.slice(3).trim().split(/\s+/)[0]
          if (tag === 'open') { flushPair(); mode = ''; continue }
          if (tag === 'find' || tag === 'del' || tag === 'delete') {
            if (addBuf.length) flushPair()
            mode = 'del'
          } else if (tag === 'rep' || tag === 'replace' || tag === 'after' || tag === 'before' || tag === 'add' || tag === 'create') {
            mode = 'add'
          } else {
            flushPair()
            mode = ''
          }
          continue
        }
        if (mode === 'del') delBuf.push(line)
        else if (mode === 'add') addBuf.push(line)
      }
      flushPair()
      if (hunks.length) return { hunks, isNew: false }
    }
  }
  const pairs = Array.isArray(args?.edits) ? args.edits : Array.isArray(args?.hunks) ? args.hunks : [args]
  const hunks = []
  for (const item of pairs) {
    if (!item || typeof item !== 'object') continue
    const oldText = item.old_text ?? item.oldText ?? item.old_string ?? item.target
    const newText = item.new_text ?? item.newText ?? item.new_string ?? item.replacement ?? item.create
    if (typeof oldText === 'string' || typeof newText === 'string') {
      const lines = computeLineDiff(oldText || '', newText || '')
      if (lines.length) hunks.push({ header: pairs.length > 1 ? `修改块 #${hunks.length + 1}` : '', lines })
    }
  }
  return { hunks, isNew: false }
}

function splitPatchSectionsByFile(rawPatch) {
  if (typeof rawPatch !== 'string' || !rawPatch.trim()) return null
  const sections = []
  let current = null
  for (const line of rawPatch.split(/\r?\n/)) {
    const patchHead = /^\*\*\* (Update|Add|Delete) File:\s+([^\r\n]+)/.exec(line)
    if (patchHead) {
      current = { path: patchHead[2].trim(), isNew: patchHead[1] === 'Add', lines: [line] }
      sections.push(current)
      continue
    }
    const openHead = /^@@:open\s+([^\r\n]+)/.exec(line)
    if (openHead) {
      current = { path: openHead[1].trim(), isNew: false, lines: [line] }
      sections.push(current)
      continue
    }
    if (/^\*\*\* (?:Begin|End) Patch/.test(line)) continue
    if (current) current.lines.push(line)
  }
  return sections.length > 1 ? sections : null
}

export function buildSingleToolReview(name, args = {}, result = null, selectionKey = '') {
  const op = (name || '').replace(/^functions\./, '')
  const info = toolSummary(op, args, result)
  if (!info.files.length || !info.diff) return null
  const rawPatch = typeof args?.input === 'string' ? args.input : typeof args?.patch === 'string' ? args.patch : ''
  const multi = splitPatchSectionsByFile(rawPatch)
  if (multi) {
    const files = multi.map(sec => {
      const subText = sec.lines.join('\n')
      const subArgs = { input: subText }
      const subDiff = diffFromArgs(op, subArgs) || { additions: 0, deletions: 0 }
      const { hunks } = extractDiffHunks(op, subArgs, null)
      const clean = sec.path.replace(/\\/g, '/')
      const key = clean.toLowerCase()
      const slash = clean.lastIndexOf('/')
      return {
        key,
        path: sec.path,
        name: slash >= 0 ? clean.slice(slash + 1) : clean,
        dir: slash > 0 ? clean.slice(0, slash) : '',
        additions: subDiff.additions,
        deletions: subDiff.deletions,
        isNew: sec.isNew,
        hunks
      }
    })
    return {
      selectionKey,
      scopeLabel: '单步变更',
      focusFile: files[0]?.key || null,
      additions: files.reduce((n, f) => n + f.additions, 0),
      deletions: files.reduce((n, f) => n + f.deletions, 0),
      files
    }
  }
  const rawPath = info.files[0]
  const clean = rawPath.replace(/\\/g, '/')
  const key = clean.toLowerCase()
  const slash = clean.lastIndexOf('/')
  const baseName = slash >= 0 ? clean.slice(slash + 1) : clean
  const dir = slash > 0 ? clean.slice(0, slash) : ''
  const { hunks, isNew } = extractDiffHunks(op, args, result)
  return {
    selectionKey,
    scopeLabel: '单步变更',
    focusFile: key,
    additions: info.diff.additions,
    deletions: info.diff.deletions,
    files: [{
      key,
      path: rawPath,
      name: baseName,
      dir,
      additions: info.diff.additions,
      deletions: info.diff.deletions,
      isNew,
      hunks
    }]
  }
}

export function displayToolName(name) {
  return name.replace(/^(functions\.)?orbit_(chat|workspace)$/, '$1forge_$2')
}

export function chatSessionId(value) {
  const id = typeof value === 'string' && value.trim().replace(/^session:\/\//i,'').toLowerCase()
  return /^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/.test(id) ? id : ''
}

function chatReport(action, args, details) {
  if (!['send','steer','create','dispatch'].includes(action) || details.status === 'review_required') return
  if (args.notice === true) return {label:'仅告知负责人，不回送'}
  // Only the receipt knows which roles, aliases and explicit IDs refer to the same session.
  const resolved = Array.isArray(details.reportTo)
  const recipients = resolved ? details.reportTo : args.reportTo
  if (!Array.isArray(recipients)) return
  if (!recipients.length) return {label:'不回送最终汇报'}
  return {label:resolved ? '最终汇报给' : '拟汇报给', recipients}
}

export function toolSummary(name, args = {}, result, rawIntent = '') {
  const op = displayToolName(name).replace(/^functions\./,'')
  if (op === 'forge_chat') {
    const details = result && typeof result === 'object' ? result.details || result : {}
    const action = args.action || details.action
    if (action === 'topic') {
      const labels = {get:'查看话题组',create:'创建话题组',edit:'设置话题组',add:'添加组员',member:'调整成员关系',detach:'解除上下级',remove:'移出组员',disband:'解散话题组',work:'更新工作进展',note:'更新共享看板',deleteNote:'移除看板记录',history:'查看话题组历史',
        permissions:'配置成员权限',grant:'临时授权指挥',revoke:'收回指挥权',respond:'回应审查意见'}
      const verb = Object.hasOwn(labels,args.topicOp) ? labels[args.topicOp] : chatActions.topic
      return {verb, category:chatActions.topic, detail:firstLine(args.name || args.role || args.sid), files:[], diff:null}
    }
    const label = action === 'history' && args.evidence ? '查阅执行证据' : Object.hasOwn(chatActions,action) ? chatActions[action] : '联系对话'
    const report = chatReport(action, args, details)
    const state = {review_required:'已读取前文，尚未发送',sent:report ? '已投递' : '已投递，不监听回复',queued:'排队中',running:'处理中',waiting:'等待用户操作',completed:'已回复',cancelled:'已取消',failed:'失败',interrupted:'未确认回复'}
    const query = action === 'wait' || action === 'status'
    const ticket = query && details.source !== 'agy' ? details.ticket || args.ticket : undefined
    // A bare history ID can resolve to an Antigravity archive. Only the receipt
    // identifies the source. A wait/status ticket never identifies a session.
    const address = details.sessionId || (!query && args.sessionId)
    const sessionId = details.source === 'agy' || (action === 'history' && !details.sessionId) ? '' : chatSessionId(address)
    const target = sessionId || ticket ? { sessionId, ticket, title: firstLine(args.title) } : null
    const progress = action === 'history' && typeof details.hasMore === 'boolean'
      ? (details.hasMore ? '还有更早' : '已到最早') : state[details.status]
    const archive = action === 'history' && details.source === 'agy'
    const agent = action === 'dispatch' && [firstLine(args.name), firstLine(args.agent)].filter(Boolean).join(' ')
    let quotes = 0, attachments = 0
    if (Array.isArray(args.citations)) {
      for (const citation of args.citations) {
        const count = Array.isArray(citation?.files) ? citation.files.length : 0
        if (citation && (citation.quote ?? !count)) quotes++
        attachments += count
      }
    }
    const subscribed = !report && details.subscribed === true && ['queued','running','waiting'].includes(details.status)
    const detail = [firstLine(args.targetRole),archive && 'Antigravity 只读',progress,subscribed && '完成后自动回送',agent,quotes && `${quotes} 段原话`,
      attachments && `${attachments} 个附件`,!target && (firstLine(address) || firstLine(args.title))].filter(Boolean).join(' · ')
    return {verb:label, category:label, detail, target, report, files:[], diff:null}
  }
  const [verb, category] = operations[op] || (op.endsWith('comfy_txt2img') ? ['生成','生成图片'] : ['调用',name])
  if (op === 'forge_audio_read' || op === 'forge_video_read') {
    const meta = result?.details || {}
    const start = meta.start_seconds ?? args.start_seconds ?? 0
    const end = meta.end_seconds ?? args.end_seconds
    const span = Number.isFinite(end) ? `${start}–${end} 秒` : ''
    const audioOnly = op === 'forge_audio_read' || (args.modalities?.length === 1 && args.modalities[0] === 'audio')
    const label = args.action === 'metadata' ? '媒体信息' : audioOnly ? '音频' : '视频'
    const omitted = Array.isArray(meta.forgeAudioRefs) && meta.forgeAudioRefs.some(ref=>ref?.omitted)
    const detail = [label,args.action !== 'metadata' && span,omitted && '超限未附加'].filter(Boolean).join(' · ')
    return {verb,category,detail,intent:formatIntent(rawIntent || args.i),files:typeof args.path === 'string' ? [args.path] : [],diff:null}
  }
  const files = []
  const isSearchOp = op === 'grep' || op === 'find' || op === 'glob'
  let embeddedRange = ''
  for (const rawPath of [args.path, args.file_path, args.filePath, args.output_path]) {
    if (typeof rawPath === 'string' && rawPath.trim()) {
      const trimmed = rawPath.trim()
      const segments = !/^https?:\/\//i.test(trimmed) && trimmed.includes(';')
        ? trimmed.split(/\s*;\s*/).filter(Boolean)
        : [trimmed]
      for (const seg of segments) {
        if (isSearchOp && /[*?]/.test(seg)) continue
        const normalized = !/^https?:\/\//i.test(seg) && seg.length > 3 ? seg.replace(/[\\/]+$/, '') : seg
        const parsed = splitPathRange(normalized)
        if (parsed.path) files.push(parsed.path)
        if (!embeddedRange && !isSearchOp && parsed.range) embeddedRange = parsed.range
      }
    }
  }
  if ((op === 'edit' || op === 'apply_patch' || op === 'patch')) {
    const rawPatch = typeof args.input === 'string' ? args.input : typeof args.patch === 'string' ? args.patch : ''
    if (rawPatch) {
      for (const match of rawPatch.matchAll(/^(?:@@:open|\*\*\* (?:Update|Add|Delete) File:)\s+([^\r\n]+)/gm)) files.push(match[1].trim())
    }
  }
  if (!files.length && typeof result?.details?.path === 'string' && result.details.path.trim()) {
    files.push(result.details.path.trim())
  }
  const intent = formatIntent(rawIntent || args.intent || args.toolSummary || args.i || result?.details?.intent)
  const cmdBrief = runOps.has(op) ? summarizeShellCommand(args.command) : firstLine(args.command)
  const brief = intent || [args.title,args.description,args.query,args.pattern,cmdBrief,args.subagentId,args.panel].map(firstLine).find(Boolean)
  const detail = brief || (op === 'todo' || op === 'todo_write' ? firstLine(args.task) || '待办事项' : op === 'eval' ? `${args.language === 'py' ? 'Python' : 'JavaScript'} 脚本` : files.length ? '' : category===name ? name : category.replace(verb,''))
  const diff = editOps.has(op) || op === 'patch' ? diffStats(op, args, result) : null
  let matches = 0
  if ((op === 'grep' || op === 'find' || op === 'glob') && result && !result.isError) {
    const d = result.details || {}
    const rawCount = d.totalMatches ?? d.totalResults ?? d.count ?? (Array.isArray(d.matches) ? d.matches.length : Array.isArray(d.files) ? d.files.length : undefined)
    if (Number.isFinite(rawCount) && rawCount > 0) matches = Number(rawCount)
  }
  return {verb,category,detail,intent,files:[...new Set(files)],range:lineRange(op, args) || embeddedRange,diff,matches}
}

function memberBlock(part, store) {
  if (!part || part.header || part.step == null) return null
  const message = store.messages?.[part.index]
  if (!message) return null
  if (part.split && typeof part.split === 'object') {
    return part.split.block != null ? (message.content?.[part.split.block] ?? null) : null
  }
  return part.split ? null : message
}

export function collectTurnFileChanges(row, store, results) {
  if (!row?.members?.length) return null
  const byFile = new Map()
  for (const part of row.members) {
    const block = memberBlock(part, store)
    if (!block || block.type !== 'toolCall') continue
    const tool = store.tools.get(part.step), result = results.get(part.step)
    const op = (block.name || tool?.toolName || '').replace(/^functions\./, '')
    if (!editOps.has(op) && op !== 'patch') continue
    const res = result || tool?.result
    if (res?.isError || tool?.isError) continue
    const effectiveArgs = tool?.args || block.arguments || {}
    const info = toolSummary(op, effectiveArgs, res, block.intent || tool?.intent || block.arguments?.i)
    if (!info.files.length) continue
    const rawPatch = typeof effectiveArgs.input === 'string' ? effectiveArgs.input : typeof effectiveArgs.patch === 'string' ? effectiveArgs.patch : ''
    const multi = splitPatchSectionsByFile(rawPatch)
    const entries = multi
      ? multi.map(sec => {
          const subArgs = { input: sec.lines.join('\n') }
          const subDiff = diffFromArgs(op, subArgs) || { additions: 0, deletions: 0 }
          const { hunks } = extractDiffHunks(op, subArgs, null)
          return { rawPath: sec.path, add: subDiff.additions, del: subDiff.deletions, isNew: sec.isNew, hunks }
        })
      : (() => {
          const delta = info.diff || { additions: 0, deletions: 0 }
          const { hunks, isNew } = extractDiffHunks(op, effectiveArgs, res)
          return info.files.map((rawPath, i) => ({
            rawPath,
            add: i === 0 ? delta.additions : 0,
            del: i === 0 ? delta.deletions : 0,
            isNew: i === 0 ? isNew : false,
            hunks: i === 0 ? hunks : []
          }))
        })()
    for (const item of entries) {
      const { rawPath, add, del, isNew, hunks: fileHunks } = item
      const key = rawPath.replace(/\\/g, '/').toLowerCase()
      const existing = byFile.get(key)
      if (existing) {
        existing.additions += add
        existing.deletions += del
        if (fileHunks.length) {
          const stepIndex = existing.hunks.length + 1
          for (const h of fileHunks) {
            existing.hunks.push(h.header ? h : { ...h, header: `第 ${stepIndex} 处变更` })
          }
        }
      } else {
        const clean = rawPath.replace(/\\/g, '/')
        const slash = clean.lastIndexOf('/')
        const name = slash >= 0 ? clean.slice(slash + 1) : clean
        const dir = slash > 0 ? clean.slice(0, slash) : ''
        byFile.set(key, { key, path: rawPath, name, dir, additions: add, deletions: del, isNew, hunks: [...fileHunks] })
      }
    }
  }
  if (!byFile.size) return null
  const files = [...byFile.values()]
  const additions = files.reduce((n, f) => n + f.additions, 0)
  const deletions = files.reduce((n, f) => n + f.deletions, 0)
  return { files, additions, deletions }
}

const readOps = new Set(['read', 'forge_audio_read', 'forge_video_read', 'grep', 'find', 'glob', 'web_search'])
const editOps = new Set(['edit', 'write', 'apply_patch', 'fuse_deliver'])
const runOps = new Set(['bash', 'exec', 'shell', 'powershell', 'eval'])

export function describeTurnFocus(row, store, results, activeTodoTitle = '') {
  const members = row.members || []
  if (row.live) {
    if (activeTodoTitle) return activeTodoTitle
    for (let i = members.length - 1; i >= 0; i--) {
      const part = members[i]
      const block = memberBlock(part, store)
      if (!block) continue
      if (block.type === 'toolCall') {
        const tool = store.tools.get(part.step), result = results.get(part.step)
        const info = toolSummary(block.name || tool?.toolName || '工具', tool?.args || block.arguments || {}, result || tool?.result, block.intent || tool?.intent || block.arguments?.i)
        if (info.intent) return info.intent
        const file = info.files[0]?.split(/[\\/]/).filter(Boolean).at(-1)
        const subject = file ? `${file}${info.range ? ' ' + info.range : ''}` : info.target?.title || info.detail
        const prefix = part.live ? '正在' : '已'
        return subject ? `${prefix}${info.verb} ${subject}` : `${prefix}${info.category}`
      }
      if (block.type === 'thinking' && part.live) return '正在思考'
    }
    return '正在处理'
  }
  // Completed turn summary matching Antigravity's Q1c aggregation:
  // "已分析 N 个文件，运行了 M 条命令，编辑了 K 个文件"
  const exploredFiles = new Set(), editedFiles = new Set()
  let exploredOps = 0, runCount = 0, editOpsCount = 0, todoCount = 0
  for (const part of members) {
    const block = memberBlock(part, store)
    if (!block || block.type !== 'toolCall') continue
    const tool = store.tools.get(part.step), result = results.get(part.step)
    const op = (block.name || tool?.toolName || '').replace(/^functions\./, '')
    if (op === 'todo' || op === 'todo_write') { todoCount++; continue }
    const info = toolSummary(op || '工具', tool?.args || block.arguments || {}, result || tool?.result, block.intent || tool?.intent || block.arguments?.i)
    if (runOps.has(op)) runCount++
    else if (editOps.has(op)) { editOpsCount++; for (const f of info.files) editedFiles.add(f) }
    else if (readOps.has(op)) { exploredOps++; for (const f of info.files) exploredFiles.add(f) }
    else exploredOps++
  }
  const parts = []
  if (exploredFiles.size === 1) parts.push(`已分析 ${[...exploredFiles][0].split(/[\\/]/).filter(Boolean).at(-1)}`)
  else if (exploredFiles.size > 1) parts.push(`已分析 ${exploredFiles.size} 个文件`)
  else if (exploredOps > 0) parts.push(`已探索 ${exploredOps} 项`)
  if (runCount > 0) parts.push(`运行了 ${runCount} 条命令`)
  if (editedFiles.size === 1) parts.push(`编辑了 ${[...editedFiles][0].split(/[\\/]/).filter(Boolean).at(-1)}`)
  else if (editedFiles.size > 1) parts.push(`编辑了 ${editedFiles.size} 个文件`)
  else if (editOpsCount > 0) parts.push(`编辑了 ${editOpsCount} 处`)
  if (parts.length) return parts.join('，')
  if (todoCount > 0) return '已更新待办清单'
  const group = describeGroup(row, store, results)
  return group.title ? `${group.title}` : '已完成'
}

export function describeGroup(group, store, results) {
  const categories = new Set(), files = new Set()
  let thoughts=0, errors=0, detail=''
  for(const part of group.members || []){
    const block = memberBlock(part, store)
    if (!block) continue
    const message = store.messages?.[part.index]
    if(block.type==='thinking'){if(thinkingText(message,block).trim())thoughts++;continue}
    const tool=store.tools.get(part.step), result=results.get(part.step)
    if(tool?.isError || tool?.result?.isError || result?.isError || message?.isError)errors++
    const info=toolSummary(block.name || block.toolName || tool?.toolName || '工具',tool?.args || block.arguments || {}, result || tool?.result, block.intent || tool?.intent || block.arguments?.i)
    categories.add(info.category)
    for(const file of info.files)files.add(file)
    if(!detail)detail=info.detail
  }
  const labels=[...categories]
  const title=labels.length ? labels.slice(0,3).join('、')+(labels.length>3?'等':'') : '思考摘要'
  return {title,files:[...files],thoughts,errors,detail:group.calls?.length===1 && !files.size ? detail : ''}
}
