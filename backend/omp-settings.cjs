'use strict'

const fs = require('node:fs/promises')
const os = require('node:os')
const path = require('node:path')
const { execFile } = require('node:child_process')
const { promisify } = require('node:util')
const { Worker, parentPort, workerData } = require('node:worker_threads')

const execute = promisify(execFile)
const pages = ['model', 'interaction', 'context', 'memory', 'files', 'shell', 'tools', 'tasks', 'providers']
const excluded = new Set([
  'hideThinkingBlock', 'expandThinkingBlocks', 'externalThinking', 'modelRoleStorage',
  'task.crossInstance', 'task.completionProbe', 'goal.statusInFooter', 'tasks.todoClearDelay',
  'read.renderMarkdown', 'read.toolResultPreview', 'lsp.projectConfig', 'lsp.localBinaries',
  'bash.gitGuard', 'bashInterceptor.enabled', 'bash.allowCompoundCommands', 'eval.autoProvision',
  'mcp.enableProjectConfig', 'mcp.renderMarkdownResults', 'tools.commandNotices',
  'browser.relay', 'browser.relayBrowser', 'browser.tern', 'browser.cmux', 'browser.webkit',
  'providers.muse-code.storeResponses', 'providers.openai-codex.daybreak',
])

// Only native menu entries with a scalar CLI counterpart can cross the IPC boundary.
function visible({ id, tab, group, type }) {
  if (!['boolean', 'enum', 'number'].includes(type) || !/^[a-zA-Z][\w.-]*$/.test(id)) return false
  if (excluded.has(id) || /auth|secret|credential|password|(?:api|access|private)[_.-]?key|token(?:$|\.)|telemetry|vault|redact|approval|interceptor|privacy|encrypt|proxy/i.test(id)) return false
  if (/^(tui|display|theme|statusLine|terminal|composer|startup|worktree|commands|async|ssh|dev|security|computer|extensionRenderers|extensionHandlers|bash\.direnv|images\.urls)\b/.test(id)) return false
  if (tab === 'providers') return group === 'Timeouts' || group === 'Protocol'
  if (tab === 'interaction') return /^(steeringMode|followUpMode|interruptMode|features\.unexpectedStopDetection)$/.test(id)
  return pages.includes(tab) && !['Developer', 'Commands & Skills', 'Computer', 'Extensions'].includes(group)
}

async function readJson(file) {
  try {
    return JSON.parse(await fs.readFile(file, 'utf8'))
  } catch (error) {
    if (error.code === 'ENOENT' || error instanceof SyntaxError) return null
    throw new Error('无法读取 OMP 菜单文件')
  }
}

// settings-zh.ts locates the bundled menu relative to this marker. Scan in chunks,
// keeping the executable out of Electron's heap and never evaluating bundled JS.
async function menuText(file) {
  const marker = Buffer.from('id: "compaction.idleEnabled"')
  const block = Buffer.allocUnsafe(1024 * 1024)
  const handle = await fs.open(file, 'r')
  try {
    let position = 0
    for (;;) {
      const { bytesRead } = await handle.read(block, 0, block.length, position)
      const index = block.subarray(0, bytesRead).indexOf(marker)
      if (index >= 0) {
        const start = Math.max(0, position + index - 6000000)
        const window = Buffer.allocUnsafe(position + index + 24000000 - start)
        const result = await handle.read(window, 0, window.length, start)
        return window.toString('utf8', 0, result.bytesRead)
      }
      if (bytesRead < block.length) return ''
      position += bytesRead - marker.length + 1
    }
  } finally {
    await handle.close()
  }
}

// The extension's cache omits computed enum values. Resolve only literal arrays,
// string constants and their spreads (e.g. the native thinking-level choices).
function nativeMenu(text) {
  const constants = new Map()
  const choices = expression => expression.replace(/\/\*.*?\*\//g, '').split(',').flatMap(part => {
    const token = part.trim().replace(/^\.\.\./, '')
    if (/^"[\w.+-]+"$/.test(token)) return [token.slice(1, -1)]
    return constants.get(token) || []
  })
  const declarations = /\bvar ([\w$]+) = (?:"([\w.+-]+)"|\[([\w$\s.,"+*/-]{1,1024})\]);/g
  const settings = /\b[\w$]+\(\{\s*id:\s*"([\w.-]+)"[^\r\n]*(?<!\}\);)\r?\n(?:(?!\}\);)[^\r\n]*\r?\n){0,120}\}\);/g
  const result = new Map()
  let declaration = declarations.exec(text)
  for (const match of text.matchAll(settings)) {
    const [body, id] = match
    const tab = /ui:\s*\{\s*tab:\s*"([\w-]+)"/.exec(body)?.[1]
    if (!tab) continue
    while (declaration && declaration.index < match.index) {
      const [, name, scalar, array] = declaration
      constants.set(name, scalar ? [scalar] : choices(array))
      declaration = declarations.exec(text)
    }
    const type = /\btype:\s*"(boolean|enum|number)"/.exec(body)?.[1]
    const group = /\bgroup:\s*"([^"]+)"/.exec(body)?.[1] || 'General'
    if (!visible({ id, tab, group, type })) continue
    const label = /\blabel:\s*"([^"]+)"/.exec(body)?.[1] || id
    const values = /\bvalues:\s*(?:\[([^\]]*)\]|([\w$]+))/.exec(body)
    const options = Array.from(body.matchAll(/value:\s*"([^"]+)",\s*label:\s*"([^"]+)"/g), ([, value, label]) => ({ value, label }))
    const defaultVal = /\bdefault:\s*(-?[\d.]+)/.exec(body)?.[1]
    result.set(id, { id, type, tab, group, label, defaultVal, options, values: values ? choices(values[1] || values[2] || '') : [] })
  }
  return result
}

// A cold scan of the bundled executable must not stall Electron's main thread.
if (workerData?.forgeMenuFile && parentPort) {
  menuText(workerData.forgeMenuFile).then(text => parentPort.postMessage(nativeMenu(text)))
}

function scanMenu(file) {
  return new Promise(resolve => {
    const worker = new Worker(__filename, { workerData: { forgeMenuFile: file } })
    worker.once('message', resolve)
    worker.once('error', () => resolve(new Map()))
    worker.once('exit', () => resolve(new Map()))
  })
}

// Supplement the installed dictionary only after the native menu supplies the key.
const translationGaps = {
  'task.pendingJobs': { label: '子代理未完成的后台任务', description: '子代理结束时，选择将仍在运行的后台任务移交给上级，或等待它们完成。' },
  'task.maxIdleAgents': { label: '空闲子代理数量上限', description: '同时保留在内存中的已完成子代理数量。超出后，最久未活动的子代理会保存到磁盘，收到消息或恢复时自动载入。0 表示不限。' },
  'compaction.spotlightTargetTokens': { label: 'Spotlight 目标 Token 数', description: 'Spotlight 上下文压缩与渐进裁剪的目标 Token 预算。' },
}

const optionLabels = new Map(Object.entries({
  auto: '自动', default: '默认', on: '开启', off: '关闭', disabled: '禁用', none: '无', all: '全部',
  minimal: '最低', low: '低', medium: '中', high: '高', xhigh: '极高', max: '最高', persistent: '持续',
  inherit: '继承', always: '始终', never: '从不', suggest: '建议', preferred: '优先', unlimited: '不限',
  global: '全局', local: '本地', remote: '远程', 'per project': '按项目', 'per project (tagged)': '按项目标记',
  'full session': '完整会话', 'last turn': '最后一轮', 'one-at-a-time': '逐条处理', immediate: '立即', wait: '等待',
  streaming: '流式传输', idle: '空闲时', compact: '压缩', 'keep alive': '保活', 'hand off': '移交', block: '等待完成',
  'any error': '任意错误', 'usage limits only': '仅用量受限时', 'all but usage limits': '除用量受限外',
  'confirm interactively': '询问确认', 'auto-fallback': '自动回退', 'cooldown expiry': '冷却结束后',
  'no limit': '不限', 'main thread only': '仅主线程', 'every prompt': '每次提问', 'every turn': '每轮',
}))

function menuOptions(entry, computed) {
  const options = new Map()
  if (entry.type === 'boolean') return []
  for (const option of entry.options || []) {
    const raw = option.value === 'default' && entry.type === 'number' ? entry.defaultVal : option.value
    if (raw == null) continue
    const value = entry.type === 'number' ? Number(raw) : raw
    if (entry.type === 'number' ? Number.isFinite(value) : typeof value === 'string') options.set(value, option.label)
  }
  if (entry.type === 'enum') {
    for (const value of computed?.values?.length ? computed.values : entry.values || []) {
      if (!options.has(value) && typeof value === 'string') options.set(value, value)
    }
  }
  return Array.from(options, ([value, label]) => ({ value, label: optionLabels.get(label.toLowerCase()) || label }))
}

function accepts(item, value) {
  if (item.type === 'enum') return item.options.some(option => option.value === value)
  return item.type === 'number' ? Number.isFinite(value) : typeof value === 'boolean'
}

async function locateExecutable(command, home) {
  const names = process.platform === 'win32' && !path.extname(command) ? [command + '.exe', command] : [command]
  const dirs = path.basename(command) === command ? (process.env.PATH || '').split(path.delimiter) : [home]
  for (const dir of dirs) {
    for (const name of names) {
      const file = path.resolve(home, dir.replace(/^"|"$/g, ''), name)
      const stat = await fs.stat(file).catch(error => {
        if (error.code !== 'ENOENT' && error.code !== 'ENOTDIR') throw error
      })
      if (stat?.isFile()) return file
    }
  }
  throw new Error('找不到 OMP 程序')
}

module.exports = function createSettings({ ompPath }) {
  const home = os.homedir()
  let executable = path.isAbsolute(ompPath) ? ompPath : undefined
  let directory
  let cached
  let writes = Promise.resolve()

  async function metadata() {
    if (!directory) {
      // `config path --json` prints a plain directory on the installed OMP build.
      const location = await config('path', '--json')
      if (!path.isAbsolute(location)) throw new Error('无法定位 OMP 全局配置目录')
      directory = location
    }
    const stat = await fs.stat(executable).catch(() => { throw new Error('无法读取 OMP 程序信息') })
    const [catalog, dict] = await Promise.all([
      readJson(path.join(directory, 'cache', 'settings-zh-catalog.json')),
      readJson(path.join(directory, 'settings-zh-dict.json')),
    ])
    const matched = catalog?.exePath && !path.relative(catalog.exePath, executable) &&
      catalog.exeSize === stat.size && Math.abs(catalog.exeMtimeMs - stat.mtimeMs) < 1000 && Array.isArray(catalog.items) && catalog.items.length
    if (cached?.mtime !== stat.mtimeMs || cached.size !== stat.size) {
      const menu = scanMenu(executable)
      cached = { mtime: stat.mtimeMs, size: stat.size, menu }
    }
    const native = await cached.menu
    const source = matched ? 'cache' : native.size ? 'exe' : 'dict'
    const entries = matched ? catalog.items : native.size ? native.values() : dict?.fallbackCatalog || []
    const definitions = []
    for (const entry of entries) {
      if (!visible(entry)) continue
      const { id: key, tab, group, type } = entry
      const options = menuOptions(entry, native.get(key))
      if (type === 'enum' && options.length < 2) continue
      const translated = dict?.items?.[key] || translationGaps[key]
      definitions.push({ key, tab, tabLabel: dict?.tabs?.[tab] || tab, group, groupLabel: dict?.groups?.[group] || group,
        label: translated?.label || entry.label, description: translated?.description, type, options })
    }
    if (!definitions.length) throw new Error('未找到当前 OMP 的设置菜单')
    return { source, definitions }
  }

  async function config(action, ...args) {
    try {
      executable ||= await locateExecutable(ompPath, home)
      const { stdout } = await execute(executable, ['config', action, ...args], {
        env: require('./engine.cjs').engineEnv(), cwd: process.env.FORGE_CONFIG_ROOT || home, windowsHide: true, timeout: 20000, maxBuffer: 4 * 1024 * 1024,
      })
      if (action === 'path') return stdout.trim()
      const data = JSON.parse(stdout)
      if (data && typeof data === 'object' && !Array.isArray(data)) return data
    } catch {
      // The CLI's output, JSON parse errors and command line can all include private config values.
    }
    throw new Error(action === 'list' || action === 'path' ? '无法读取 OMP 设置' : 'OMP 未能保存设置，请检查设置值和配置文件')
  }

  async function list() {
    const [{ definitions, source }, effective, global] = await Promise.all([
      metadata(), config('list', '--json'), config('list', '--scope=global', '--json'),
    ])
    const items = []
    for (const item of definitions) {
      const setting = effective[item.key]
      if (setting?.type !== item.type || !accepts(item, setting.value)) continue
      item.description ||= setting.description || ''
      item.value = setting.value
      item.custom = Object.hasOwn(global, item.key)
      items.push(item)
    }
    items.sort((a, b) => pages.indexOf(a.tab) - pages.indexOf(b.tab))
    return { items, path: path.join(directory, 'config.yml'), source }
  }

  async function update({ key, value, reset = false }) {
    const [{ definitions }, effective] = await Promise.all([metadata(), config('list', '--json')])
    const item = definitions.find(item => item.key === key && effective[key]?.type === item.type)
    if (!item || typeof reset !== 'boolean') throw new Error('设置项不可用')
    if (reset) await config('reset', key, '--json')
    else {
      if (!accepts(item, value)) throw new Error('设置值无效')
      await config('set', key, '--json', '--', String(value))
    }
    return list()
  }

  // The native CLI rewrites global config.yml. Avoid concurrent read-modify-write cycles.
  function set(request) {
    const result = writes.then(() => update(request))
    writes = result.catch(() => {})
    return result
  }
  return { list, set }
}
