'use strict'

const { DEFAULT_EXTENSIONS, OPT_IN_EXTENSIONS, PROTECTED_EXTENSIONS } = require('./omp-resources.cjs')
const managed = new Set([...DEFAULT_EXTENSIONS, ...OPT_IN_EXTENSIONS, ...PROTECTED_EXTENSIONS].map(name => name.toUpperCase()))
const bundleLimit = 4 * 1024 * 1024
const fileLimit = 512 * 1024
const sectionLimit = 512
const fileCountLimit = 1024
const format = 'revar-forge-profile'

// Do not echo parser exceptions, invalid field names, local paths or rejected content to the renderer.
class ProfileError extends Error {}
function check(ok, message = '配置分享文件格式无效或包含不支持的字段') {
  if (!ok) throw new ProfileError(message)
}
const record = value => value !== null && typeof value === 'object' && !Array.isArray(value)
const exact = (value, ...keys) => record(value) && Object.keys(value).length === keys.length && keys.every(k => Object.hasOwn(value, k))

// Both directions use the same checks. Never silently rewrite code or a prompt.
const credentials = [
  /-----BEGIN [A-Z0-9 ]*(?:PRIVATE KEY|CERTIFICATE)-----|(?:ssh-(?:rsa|ed25519)|ecdsa-sha2-\S+)[ \t]+[A-Za-z0-9+/]{12}/i,
  /(?:\bsk-(?:proj-|ant-)?[\w-]{6,}|gh[pousr]_[\w-]{8,}|github_pat_|glpat-|xox[baprs]-|AIza[\w-]{16}|(?:AKIA|ASIA)[A-Z0-9]{16}|\beyJ[\w-]{6,}\.[\w-]+\.[\w-]+)/i,
  /\bBearer\s+[\w+.~/-]{3,}|\bBasic\s+[A-Za-z\d+/]{12,}={0,2}|[a-z][a-z\d+.-]{0,20}:\/\/[^\s/@]+@/i,
  /(?:(?:api|access|private|secret|auth|client|signing)[ _-]?key|client[ _-]?id|secret|passw(?:or)?d|passphrase|pwd|token|cookies?|authorization|credentials?|session[ _-]?(?:key|id)|(?:^|[^\w])auth|密钥|密码|令牌|口令|凭据)["'`* \t]{0,10}(?:[=:：|>]|\bis\b|是|为)/im,
  /(?:--?(?:api[-_]?key|password|token|secret|cookie|auth)|\b(?:api[ _-]?key|secret|access[_ -]?token|password)|密钥|密码|令牌)\s+["'`]?[\w+./=-]{5,}/i,
  /(?:[?&](?:key|code|signature|sig|access_token|auth|jwt)=|\$\$SEC\d+\$\$|\b[A-F\da-f]{32,}\b|[A-Za-z\d+/_=-]{64,})/i,
  /["'](?:role|type)["']\s*:\s*["'](?:user|assistant|session|message|toolResult)["']|(?:^|\n)(?:用户|助手|user|assistant)\s*[:：]/i,
]
function privateAddress(text) {
  if (text.includes('@')) {
    for (const [, domain] of text.matchAll(/[\p{L}0-9_.%+-]@([a-z0-9-]+(?:\.[a-z0-9-]+)+)/giu)) {
      if (!/(?:^|\.)(?:example\.(?:com|net|org)|example|invalid|test)$/i.test(domain)) return true
    }
  }
  return /(?:^|[^\w.])(?:10\.\d{1,3}|172\.(?:1[6-9]|2\d|3[01])|192\.168|169\.254)\.\d{1,3}\.\d{1,3}(?![\w.])/.test(text) ||
    /\[(?:f[cd][a-f\d]{2}|fe[89ab][a-f\d]):[a-f\d:]+\]/i.test(text)
}
function privateText(text) {
  if (/[\x00-\x08\x0b\x0c\x0e-\x1f\x7f-\x9f\u200b-\u200f\u202a-\u202e\u2066-\u2069\ud800-\udfff]/u.test(text)) return true
  const value = text.normalize('NFKC').replace(/\\(?:u00|x)([a-f\d]{2})|%([a-f\d]{2})/gi, (_, hex, encoded) => String.fromCharCode(parseInt(hex || encoded, 16)))
  if (credentials.some(pattern => pattern.test(value)) || privateAddress(value)) return true
  // Permit the interpreter line of a portable script. Reject drive, UNC, home and POSIX paths.
  const paths = value.replace(/^#!\s*\/(?:usr\/)?bin\/(?:env|bash|sh|python[\d.]*|node)\b/, '#!')
  return /(?:file:\/\/|[a-z]:[\\/](?!\/)|\b[a-z]:\/\/|\\\\[\w$?.\p{L}-]+[\\/]|~[\\/]|(?:^|[^\w.])\/(?:users|home|root|mnt|private|tmp|volumes|media|opt|etc|var|srv|data|workspace|projects?)[\\/])/imu.test(paths) ||
    /(?:^|[\s"'`(=\[<：])(?:\/\/|[\\/])[\p{L}0-9_.-]+(?: [\p{L}0-9_.-]+){0,5}[\\/][\p{L}0-9_.-]/mu.test(paths)
}

const bool = value => typeof value === 'boolean'
const integer = (min, max) => value => Number.isInteger(value) && value >= min && value <= max
const oneOf = (...values) => value => values.includes(value)
const tokens = integer(1, 10000000)
const sensitiveName = /(?:api|private|secret|access|signing)[_-]?key|(?:access|auth|refresh|session)[_-]?token|passw(?:or)?d|credential|cookiejar|密钥|密码|凭据|登录状态|聊天记录|历史记录|缓存/i
function identifier(name) {
  return /^[\p{L}0-9][\p{L}0-9_.+-]{0,95}$/u.test(name) && !name.includes('..') &&
    !/(?:^|[_.-])(?:constructor|prototype|auth|cookie|passw(?:or)?d|credentials?|secret|token|(?:api|private|access)[_-]?key)(?:$|[_.-])/i.test(name) &&
    !sensitiveName.test(name) && !privateText(name)
}
function route(value) {
  if (typeof value !== 'string' || value.length > 512) return false
  const parts = value.split('/')
  return parts.length >= 2 && parts.length <= 8 && parts.every(identifier)
}
const model = value => value === 'parent' || route(value)
const roleOrRoute = value => route(value) || (typeof value === 'string' && value.startsWith('@') && identifier(value.slice(1)))
const method = oneOf('soft', 'handoff', 'remote', 'prune', 'spotlight')
const order = v => Array.isArray(v) && v.length <= 5 && v.every(method) && new Set(v).size === v.length
const compaction = {
  enabled: bool, midTurnEnabled: bool, idleEnabled: bool,
  thresholdPercent: v => v === -1 || integer(1, 100)(v), thresholdTokens: v => v === -1 || tokens(v), keepRecentTokens: tokens,
}
const nativeCompaction = {
  ...compaction, asyncEnabled: bool, supersedeReads: bool, dropUseless: bool, summaryMaxTokens: tokens,
  reserveTokens: tokens, idleThresholdTokens: tokens, idleTimeoutSeconds: integer(0, 86400),
  handoffTimeoutSeconds: integer(0, 86400), spotlightTargetTokens: tokens,
  methodOrder: order, idleMethodOrder: order,
}
const task = { maxConcurrency: integer(1, 256), maxRecursionDepth: integer(0, 10) }
const nativeTask = {
  ...task, eager: oneOf('default', 'preferred', 'always'), autoParallel: oneOf('off', 'suggest', 'on'),
  batch: bool, steps: bool, structured: bool, enableEffort: bool, enableLsp: bool, showResolvedModelBadge: bool,
  maxEffort: oneOf('off', ...require('./effort.mjs').nativeDepths), workerThreads: integer(0, 64),
  maxRuntimeMs: integer(0, 86400000), agentIdleTtlMs: integer(0, 86400000), softRequestBudget: integer(0, 100000),
  maxIdleAgents: integer(0, 1024),
}

// One opt-in per leaf. A shared route is an ID only, never a provider definition, model registry or key.
const settings = new Map()
function setting(source, kind, name, valid, label = name) {
  settings.set(`${source}.${name}`, { source, kind, keys: name.split('.'), valid,
    label: (source === 'forge' ? 'Forge 全局 · ' : 'FOMP · ') + label })
}
setting('forge', 'instructions', 'instructions', v => typeof v === 'string' && v.length <= 12000 && !!v.trim(), '附加指令')
setting('forge', 'compaction', 'originalTurns', bool, '压缩保留原文')
setting('forge', 'compaction', 'compactionModel', model, '压缩模型')
setting('forge', 'task', 'subagentModel', model, '普通子代理模型')
const thinkingLevel = oneOf(...require('./effort.mjs').selectors)
setting('forge', 'compaction', 'compactionThinkingLevel', thinkingLevel, '压缩思考强度')
setting('forge', 'task', 'subagentThinkingLevel', thinkingLevel, '普通子代理思考强度')
for (const [source, group, schema] of [
  ['forge', 'compaction', compaction], ['forge', 'task', task],
  ['fomp', 'compression', nativeCompaction], ['fomp', 'compaction', nativeCompaction], ['fomp', 'task', nativeTask],
]) {
  for (const [key, valid] of Object.entries(schema)) {
    setting(source, group === 'task' ? 'task' : 'compaction', `${group}.${key}`, valid,
      key === 'idleMethodOrder' ? '空闲压缩方法顺序' : undefined)
  }
}

// Keep the model/agent key as a single YAML path component, including embedded dots and slashes.
const mappings = new Map()
function mapping(group, name, key, valid, label) {
  mappings.set(`fomp.${group}.${name}`, { source: 'fomp', kind: group === 'task' ? 'task' : 'compaction',
    keys: [group, name], key, valid, label: `FOMP · ${label}` })
}
mapping('task', 'agentModelOverrides', identifier, roleOrRoute, '子代理模型覆盖')
for (const group of ['compaction', 'compression']) mapping(group, 'modelThresholds', route, tokens, '模型压缩阈值')
function preference(id) {
  if (settings.has(id)) return settings.get(id)
  if (typeof id !== 'string' || id.length > 560) return
  for (const [prefix, spec] of mappings) {
    if (!id.startsWith(prefix + '.')) continue
    const name = id.slice(prefix.length + 1)
    check(spec.key(name), '代理名或模型标识不安全，已排除本机专用项')
    return { ...spec, keys: [...spec.keys, name], label: `${spec.label} · ${name}` }
  }
}

const forbidden = /(?:^|[._ -])(?:auth|oauth|tokens?|secrets?|passw(?:or)?ds?|credentials?|cookies?|(?:api|private|secret|access)[-_]?keys?|id_(?:rsa|dsa|ed25519|ecdsa)|keys?|login|history|chats?|conversations?|sessions?|transcripts?|backups?|cache|logs?|database|models?|state|settings|config|env|vault|node_modules|venv|dist|build|tmp|temp|__pycache__|__proto__|constructor|prototype)(?:$|[._ -])/i
const script = /\.(?:[cm]?[jt]s|[jt]sx|py|ps1|sh|bash|zsh|bat|cmd|rb|lua)$/i
const extension = /\.(?:[cm]?[jt]s|[jt]sx)$/i
function safeName(name) {
  return name.length <= 128 && /^[\p{L}0-9_][\p{L}0-9_+.() -]*$/u.test(name) && !/[. ]$/.test(name) &&
    !/^(?:con|prn|aux|nul|com[0-9]|lpt[0-9]) *(?:\.|$)/i.test(name) && !forbidden.test(name) && !sensitiveName.test(name) && !privateText(name)
}
function category(id, directory) {
  if (id === 'APPEND_SYSTEM.md' && !directory) return 'instructions'
  const parts = id.split('/')
  if (parts.length !== 2 || !safeName(parts[1])) return
  const [root, name] = parts
  if (root === 'agents' && !directory && /\.md$/i.test(name)) return 'agent'
  if (root === 'skills' && directory) return 'skill'
  if (root === 'extensions' && !managed.has(name.toUpperCase()) && (directory || extension.test(name))) return 'extension'
}
function allowedChild(name, directory) {
  return safeName(name) && (directory ? !/^(?:archives?|artifacts?|outputs?|data|reports?|workspace|backups?|storage)$/i.test(name)
    : script.test(name) || /\.(?:md|txt)$/i.test(name))
}
const privacyWarning = '包含疑似凭据、私人路径、邮箱、内网地址、历史记录或不可见字符'
function review(section) {
  const { id } = section
  const spec = preference(id)
  if (spec) {
    const { value } = section
    check(exact(section, 'id', 'value') && spec.valid(value), spec.key
      ? '模型映射包含不兼容或不安全的本机标识、角色或阈值' : '配置值超出允许的类型或范围')
    check(typeof value !== 'string' || !privateText(value), privacyWarning)
    const preview = typeof value === 'string' ? value : JSON.stringify(value)
    return { id, label: spec.label, kind: spec.kind, code: false, files: [spec.source === 'forge' ? 'scopes.json' : 'config.yml'],
      bytes: Buffer.byteLength(preview), preview, conflict: false }
  }
  const { files } = section
  check(exact(section, 'id', 'files') && typeof id === 'string' && id.length <= 160 && Array.isArray(files) && files.length && files.length <= 128)
  const directory = files.length !== 1 || files[0]?.path !== id
  const kind = category(id, directory)
  check(kind, '不允许分享此路径、受管资源或文件类型')
  let code = kind === 'extension', bytes = 0, entry = !directory
  for (const file of files) {
    check(exact(file, 'path', 'text') && typeof file.path === 'string' && file.path.length <= 320 && typeof file.text === 'string')
    if (directory) {
      check(file.path.startsWith(id + '/'), '文件不属于所选目录')
      const parts = file.path.slice(id.length + 1).split('/')
      check(parts.length <= 6 && parts.every((name, i) => allowedChild(name, i < parts.length - 1)), '目录包含不允许的路径或文件类型')
      if (parts.length === 1 && (kind === 'skill' ? /^SKILL\.md$/i.test(parts[0]) : /^index\./i.test(parts[0]) && extension.test(parts[0]))) entry = true
    }
    const size = Buffer.byteLength(file.text)
    check(size <= fileLimit, '单个文本文件超过 512 KiB')
    check(!privateText(file.text), privacyWarning)
    bytes += size
    code ||= script.test(file.path)
  }
  check(entry, '技能缺少 SKILL.md 或扩展目录缺少入口脚本')
  const preview = files.length === 1 ? files[0].text : files.map(f => `--- ${f.path} ---\n${f.text}`).join('\n\n')
  return { id, label: id, kind, files: files.map(f => f.path), code, bytes, preview, conflict: false }
}

// Include implicit parents so that A/a, file/directory and Windows case aliases cannot collide.
function uniquePaths(sections) {
  const names = new Map()
  let count = 0
  for (const section of sections) {
    for (const { path } of section.files || []) {
      check(++count <= fileCountLimit, '分享文件数量过多')
      const parts = path.split('/')
      let parent = ''
      for (const [i, part] of parts.entries()) {
        const name = parent + part, key = name.normalize().toUpperCase()
        const prior = names.get(key)
        parent = name + '/'
        const directory = i < parts.length - 1
        check(!prior || (directory && prior === parent), '分享路径存在重复或大小写冲突')
        names.set(key, directory ? parent : name)
      }
    }
  }
}
function pack(sections) {
  uniquePaths(sections)
  const text = JSON.stringify({ format, version: 1, sections }, null, 2) + '\n'
  check(Buffer.byteLength(text) <= bundleLimit, '导出超过 4 MiB，请分批选择')
  return { text, count: sections.length }
}
function unpack(text) {
  check(typeof text === 'string' && Buffer.byteLength(text) <= bundleLimit, '请选择不超过 4 MiB 的 JSON 文件')
  let data
  try { data = JSON.parse(text.replace(/^\uFEFF/, '')) } catch { throw new ProfileError('无法解析分享文件，请检查 JSON 格式') }
  check(exact(data, 'format', 'version', 'sections') && data.format === format && data.version === 1 && Array.isArray(data.sections))
  check(data.sections.length > 0 && data.sections.length <= sectionLimit && data.sections.every(record), '分享项为空、数量过多或格式不正确')
  const items = data.sections.map(review)
  check(new Set(items.map(item => item.id)).size === items.length, '分享项重复')
  uniquePaths(data.sections)
  return { sections: data.sections, items }
}

module.exports = { ProfileError, check, record, settings, mappings, preference, category, allowedChild, review, pack, unpack,
  fileLimit, bundleLimit, sectionLimit, fileCountLimit }
