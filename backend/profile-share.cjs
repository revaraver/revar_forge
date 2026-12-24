'use strict'

const fs = require('node:fs')
const { randomUUID } = require('node:crypto')
const { isDeepStrictEqual } = require('node:util')
const YAML = require('yaml')
const { ProfileError, check, record, settings, mappings, preference, category, allowedChild, review, pack, unpack,
  bundleLimit, sectionLimit, fileCountLimit } = require('./profile-policy.cjs')
const { stamp, unchanged, rootPath, directory, readText, apply } = require('./profile-storage.cjs')

const sources = {
  forge: { root: 'data', relative: 'scopes.json' },
  fomp: { root: 'agent', relative: 'config.yml' },
}
function preferences(roots, source) {
  const { root, relative } = sources[source]
  const before = readText(roots[root], relative, 8 * 1024 * 1024)
  try {
    if (source === 'forge') {
      const store = before === undefined ? { global: {}, projects: {}, sessions: {}, templates: [] } : JSON.parse(before)
      check(record(store?.global) && record(store.projects) && record(store.sessions) && Array.isArray(store.templates))
      return { root, relative, before, values: store.global, store }
    }
    // Keep comments and unrelated settings. Aliases could change unselected values via an anchor.
    const doc = YAML.parseDocument(before || '', { prettyErrors: false })
    check(!doc.errors.length && !doc.warnings.length && (!doc.contents || YAML.isMap(doc.contents)))
    YAML.visit(doc, (_, node) => { check(!node?.anchor && !YAML.isAlias(node)) })
    return { root, relative, before, values: doc.toJS({ maxAliasCount: 0 }) || {}, doc }
  } catch {
    throw new ProfileError(`${relative} 结构异常或包含不支持的 YAML 引用，已保留原配置`)
  }
}
function field(values, keys) {
  for (const key of keys) {
    check(record(values), '现有配置分组不是对象，已保留原配置')
    if (!Object.hasOwn(values, key)) return
    values = values[key]
  }
  return values
}
function setField(values, keys, value) {
  for (let i = 0; i < keys.length - 1; i++) values = (values[keys[i]] ??= {})
  values[keys.at(-1)] = value
}
function renderYaml(local) {
  const text = local.doc.toString({ lineWidth: 0 })
  check(isDeepStrictEqual(YAML.parse(text, { maxAliasCount: 0 }), local.values), '无法无损保留现有 config.yml，已取消导入')
  return text
}

async function previewExport(roots) {
  const sections = [], items = [], warnings = []
  let skipped = 0, scanned = 0, bytes = 0, count = 0, limited = false
  function warning(name, error) {
    if (warnings.length >= 40) { skipped++; return }
    warnings.push(`${name} 未纳入分享。${error instanceof ProfileError ? error.message : '无法安全读取'}`)
  }
  function add(section) {
    if (sections.length === sectionLimit) { limited = true; return }
    const item = review(section)
    sections.push(section)
    items.push(item)
  }
  for (const [source, { relative }] of Object.entries(sources)) {
    try {
      const { values } = preferences(roots, source)
      for (const [id, spec] of settings) {
        if (spec.source !== source) continue
        try {
          const value = field(values, spec.keys)
          if (value !== undefined) add({ id, value })
        } catch (error) { warning(spec.label, error) }
      }
      for (const [prefix, spec] of mappings) {
        if (spec.source !== source) continue
        try {
          const map = field(values, spec.keys)
          if (map === undefined) continue
          check(record(map), '本机模型映射不是对象')
          for (const [name, value] of Object.entries(map)) {
            if (limited) break
            try { add({ id: `${prefix}.${name}`, value }) } catch (error) { warning(spec.label, error) }
          }
        } catch (error) { warning(spec.label, error) }
      }
      for (const name of ['compaction', 'compression', 'task']) {
        if (record(values[name]) && Object.keys(values[name]).some(key => {
          const id = `${source}.${name}.${key}`
          return !settings.has(id) && !mappings.has(id)
        })) {
          warnings.push(`${relative} 的 ${name} 分组仅纳入允许分享的字段。`)
        }
      }
    } catch (error) { warning(relative, error) }
  }
  function file(path) {
    const text = readText(roots.agent, path)
    if (text === undefined) return
    bytes += Buffer.byteLength(text)
    if (bytes > bundleLimit * 2 || ++count > fileCountLimit) {
      limited = true
      throw new ProfileError('超出预览总量限制')
    }
    return { path, text }
  }
  async function *entries(relative) {
    const dir = directory(roots.agent, relative)
    if (!dir) return
    for await (const entry of await fs.promises.opendir(dir)) {
      if (limited || ++scanned > 4096) { limited = true; return }
      if (entry.isFile() || entry.isDirectory()) yield entry
      else skipped++
    }
  }
  async function collect(relative, depth, files) {
    for await (const entry of entries(relative)) {
      if (!allowedChild(entry.name, entry.isDirectory())) { skipped++; continue }
      const name = `${relative}/${entry.name}`
      check(depth < 6 && name.length <= 320 && files.length < 128, '目录层级、路径长度或文件数超限')
      if (entry.isDirectory()) await collect(name, depth + 1, files)
      else {
        const item = file(name)
        check(item, '文件在读取期间发生变化')
        files.push(item)
      }
    }
  }
  const prompt = 'APPEND_SYSTEM.md'
  try {
    const item = file(prompt)
    if (item) add({ id: prompt, files: [item] })
  } catch (error) { warning(prompt, error) }
  for (const root of ['agents', 'extensions', 'skills']) {
    if (limited) break
    try {
      for await (const entry of entries(root)) {
        const id = `${root}/${entry.name}`
        if (!category(id, entry.isDirectory())) { skipped++; continue }
        try {
          const files = []
          if (entry.isDirectory()) await collect(id, 0, files)
          else {
            const item = file(id)
            if (item) files.push(item)
          }
          if (!limited && files.length) add({ id, files })
        } catch (error) { warning(id, error) }
      }
    } catch (error) { warning(root, error) }
  }
  if (skipped) warnings.push(`已跳过 ${skipped} 项受管资源、链接、非白名单文件或无法安全读取的内容。技能和扩展可能缺少依赖，请核对文件清单。`)
  if (limited) warnings.push('达到预览数量或大小上限，其余项目未纳入分享。')
  return { sections, items, warnings }
}

// Preview and commit resolve the same schema against current local data. Pin only the selected
// preference leaves, so concurrent edits to other project/session settings survive a merge.
function plan(roots, sections, expected, call) {
  const local = new Map(), stamps = new Map(), conflicts = new Set(), patch = {}, changes = []
  let total = 0
  function compare(id, key, before, after) {
    const hash = stamp(before)
    if (expected) unchanged(expected.get(key), hash)
    else stamps.set(key, hash)
    if (before !== undefined && before !== after) conflicts.add(id)
    return expected && before !== after
  }
  for (const { id, value, files } of sections) {
    const spec = preference(id)
    if (spec) {
      const { source, keys } = spec
      if (!local.has(source)) local.set(source, preferences(roots, source))
      const entry = local.get(source)
      if (compare(id, id, JSON.stringify(field(entry.values, keys)), JSON.stringify(value))) {
        entry.changed = true
        setField(entry.values, keys, value)
        if (source === 'forge') setField(patch, keys, value)
        else entry.doc.setIn(keys, value)
      }
    } else {
      for (const { path: relative, text } of files) {
        const before = readText(roots.agent, relative)
        if (before !== undefined) total += Buffer.byteLength(before)
        check(total <= 16 * 1024 * 1024, '待备份文件过大，请分批导入')
        if (compare(id, relative, before, text)) changes.push({ root: 'agent', relative, before, after: text })
      }
    }
  }
  for (const source of ['fomp', 'forge']) {
    const entry = local.get(source)
    if (!entry?.changed) continue
    const { root, relative, before } = entry
    const after = entry.doc ? renderYaml(entry) : call ? undefined : JSON.stringify(entry.store)
    changes.push({ root, relative, before, after })
  }
  return { stamps, conflicts, patch, changes }
}

// Keep a bounded, short-lived copy of exactly what the user reviewed. Confirmation never accepts
// paths, file content, claims about executable code or conflict flags from the renderer.
const previews = new Map()
function discard(token) {
  clearTimeout(previews.get(token).timer)
  previews.delete(token)
}
function remember(roots, action, { sections, items, warnings = [] }) {
  const importing = action === 'previewImport'
  if (items.some(({ id }) => /^(?:forge\.(?:subagentModel|compactionModel)|fomp\.(?:task\.agentModelOverrides|(?:compression|compaction)\.modelThresholds)\.)/.test(id))) {
    warnings.push('仅分享模型标识或角色名称，不含提供商配置和凭据。请核对接收设备上的对应模型和角色，缺少时这些偏好可能无法生效。')
  }
  const { stamps, conflicts } = importing ? plan(roots, sections) : {}
  if (importing) for (const item of items) item.conflict = conflicts.has(item.id)
  const code = new Set(items.filter(item => item.code).map(item => item.id))
  const token = randomUUID()
  if (previews.size >= 4) discard(previews.keys().next().value)
  const timer = setTimeout(() => previews.delete(token), 15 * 60 * 1000).unref()
  previews.set(token, { roots, action: importing ? 'import' : 'export', stamps, conflicts, code, timer,
    entries: new Map(sections.map(section => [section.id, section])) })
  return { token, items, warnings }
}
function selection(roots, { action, token, sections, allowCode, overwrite }) {
  const preview = previews.get(token)
  check(preview && preview.action === action && preview.roots.agent === roots.agent && preview.roots.data === roots.data,
    '预览已失效，请重新预览后再确认')
  check(Array.isArray(sections) && sections.length && sections.length <= sectionLimit && new Set(sections).size === sections.length,
    '请选择至少一个有效且不重复的分享项')
  const selected = sections.map(id => {
    check(preview.entries.has(id), '包含未经预览的分享项')
    if (action === 'import') {
      check(allowCode === true || !preview.code.has(id), '请明确授权导入扩展或脚本代码')
      check(overwrite === true || !preview.conflicts.has(id), '请明确允许覆盖冲突项')
    }
    return preview.entries.get(id)
  })
  return { selected, stamps: preview.stamps }
}
const writing = new Set()
module.exports = async function profileShare({ agent, dataDir, request, call }) {
  try {
    const roots = { agent: rootPath(agent), data: rootPath(dataDir) }
    check(record(request), '无效的配置分享请求')
    const { action, token } = request
    if (action === 'previewExport') return remember(roots, action, await previewExport(roots))
    if (action === 'previewImport') return remember(roots, action, unpack(request.text))
    check(action === 'export' || action === 'import', '不支持的配置分享操作')
    const { selected, stamps } = selection(roots, request)
    if (action === 'export') return pack(selected)
    check(!writing.has(roots.agent), '正在导入配置，请稍后重新预览')
    discard(token)
    writing.add(roots.agent)
    try {
      const { changes, patch } = plan(roots, selected, stamps, call)
      const backupDir = await apply(roots, changes, patch, call)
      return { count: selected.length, backupDir }
    } finally { writing.delete(roots.agent) }
  } catch (error) {
    if (error instanceof ProfileError) throw error
    throw new ProfileError('配置分享失败，请检查配置格式、目录权限与可用空间')
  }
}
