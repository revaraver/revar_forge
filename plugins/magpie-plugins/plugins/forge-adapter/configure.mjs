import { lstatSync, readFileSync, renameSync, rmSync, utimesSync, writeFileSync } from 'node:fs'
import { dirname, join, resolve, sep } from 'node:path'
import { fileURLToPath } from 'node:url'
import { randomUUID } from 'node:crypto'
import { locateForge } from './locate.mjs'
import { watchForge } from './rescan.mjs'

// Only the Bun host and the local picker can read files. The isolated Magpie
// runtimes accept relative JS imports, but neither JSON nor node:fs.
const prefix = 'export default '
const json = file => JSON.parse(readFileSync(file, 'utf8').replace(/^\uFEFF/, ''))
function profileAt(base) {
  const file = join(base, 'profile.mjs')
  const text = readFileSync(file, 'utf8')
  if (!text.startsWith(prefix)) throw Error('插件配置损坏，请重新解压原始插件包。')
  return { file, text, value: JSON.parse(text.slice(prefix.length)) }
}

function save(profile, entry, value) {
  const text = prefix + JSON.stringify(value) + '\n'
  if (profile.text === text) return
  const tmp = profile.file + '.' + randomUUID() + '.tmp'
  try {
    writeFileSync(tmp, text, { flag: 'wx', mode: 0o600 })
    renameSync(tmp, profile.file)
    // Magpie fingerprints the entry itself, not its imported modules.
    const now = new Date()
    utimesSync(entry, now, now)
  } finally {
    rmSync(tmp, { force: true })
  }
}

function rules(dataDir) {
  const file = join(dataDir, 'magpie-model-compat.json')
  const stat = lstatSync(file, { throwIfNoEntry: false })
  if (!stat) return {}
  const invalid = '请检查 magpie-model-compat.json 的 aliases，使用「供应商/模型」到实际模型名的映射。'
  if (!stat.isFile() || stat.size > 65536) throw Error(invalid)
  let aliases
  try { aliases = json(file)?.aliases } catch { throw Error(invalid) }
  if (!aliases || typeof aliases !== 'object' || Array.isArray(aliases)) throw Error(invalid)
  for (const [key, model] of Object.entries(aliases)) {
    if (!/^[^/\s]+\/\S+$/.test(key) || typeof model !== 'string' || !/^\S+$/.test(model)) throw Error(invalid)
  }
  return { aliases }
}

function configure(base, action, input) {
  const { magpie } = json(join(base, 'package.json'))
  const adapter = !!magpie.agent
  const profile = profileAt(base)
  const option = action === 'load' ? input?.forgeRoot ?? '' : profile.value.option || ''
  const previous = profile.value.manual || ''
  const manual = action === '--manual' ? input : action === '--auto' ? '' : previous
  const value = {}
  if (manual) value.manual = manual
  if (option) value.option = option
  const status = { ok: false, manual: option || manual, dataDir: '', source: option ? 'Magpie' : '', error: '' }
  if (option && action !== 'load' && action !== '--status') {
    return { ...status, error: 'Magpie 的插件选项已指定 forgeRoot。请先清空该选项，再使用目录选择器。' }
  }
  try {
    if (typeof option !== 'string' || (action === '--manual' && !manual?.trim())) throw Error('请指定有效的 Forge 绝对路径。')
    const target = locateForge({ base, manual: option || manual })
    status.source ||= target.source
    status.dataDir = target.dataDir
    if (adapter) {
      if (/[$\r\n]/.test(target.agentDir)) throw Error('Magpie 会展开路径变量，请选择不含 $ 和换行的目录。')
      value.dir = target.agentDir.split(sep).join('/')
    } else {
      Object.assign(value, rules(target.dataDir))
    }
    status.ok = true
  } catch (error) {
    status.error = error.message
    // A bad pick must not replace the current selection. During automatic
    // startup invalidate a stale destination before Magpie can write to it.
    if (action === '--manual') return status
    if (adapter) value.error = status.error
    if (!adapter && error.code === 'FORGE_NOT_FOUND') {
      status.ok = true
      status.source = 'gateway'
      status.error = ''
    }
  }
  if (action !== '--status') save(profile, join(base, magpie.agent || magpie.middleware), value)
  return status
}

export function initialize(base, options) {
  function refresh() {
    const status = configure(base, 'load', options)
    if (!status.ok) console.warn('[revar_forge] ' + status.error)
    return status
  }
  const status = refresh()
  watchForge({ base, status, refresh })
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    const [, , action, input] = process.argv
    if (!['--status', '--auto', '--manual'].includes(action)) throw Error('请选择查看、自动扫描或手动指定。')
    const status = configure(dirname(fileURLToPath(import.meta.url)), action, input)
    console.log(JSON.stringify(status))
    if (!status.ok) process.exitCode = 1
  } catch (error) {
    console.log(JSON.stringify({ ok: false, manual: '', dataDir: '', source: '', error: error.message }))
    process.exitCode = 1
  }
}
