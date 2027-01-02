'use strict'

const fs = require('node:fs')
const path = require('node:path')
const { createHash, randomUUID } = require('node:crypto')

const defaults = [
  ['开发', '软件开发', { layout: 'code', autoFold: true, instructions: '修改前先理解项目约定。完成后说明验证结果和仍有风险的部分。' }],
  ['调查', '问题调查', { layout: 'code', autoFold: false, approvalMode: 'always-ask', instructions: '先收集证据，区分已知事实和假设。修改前说明根因及影响范围。' }],
  ['研究', '深度研究', { layout: 'focus', thinkingLevel: 'high', instructions: '列出关键问题，追溯一手来源，区分事实、推断和仍需核实的信息。' }],
  ['漫剧', '漫剧制作', { layout: 'media', plugins: { 'local-comfyui': { panel: true } }, instructions: '先确定分镜、角色设定和画面风格，再按镜头编号整理素材与制作进度。' }],
  ['图片', '图像生成', { layout: 'media', plugins: { 'local-comfyui': { panel: true } }, instructions: '记录图像参数、参考素材和输出位置，保留可重复使用的生成设置。' }],
  ['视频', '视频生成', { layout: 'media', plugins: { 'local-comfyui': { panel: true } }, instructions: '核对时长、帧率、画幅和关键帧，按版本记录生成参数与输出位置。' }],
  ['模型', '模型测试', { layout: 'code', autoFold: false, instructions: '固定输入和评估标准，分开报告实测数据、估算与缺失指标。' }],
].map(([key, name, config]) => ({ id: `builtin:${key}`, name, config, builtin: true }))

const { record, readScopes: read, scopeConfigs, serializeScopes } = require('./scope-store.mjs')
const validKey = key => key && !['__proto__', 'constructor', 'prototype'].includes(key) && !/[\x00-\x1f]/.test(key)
const string = max => value => typeof value === 'string' && value.length <= max && !value.includes('\0')
const identifier = value => string(512)(value) && validKey(value) && value.trim() === value
const oneOf = (...values) => value => values.includes(value)
const range = (min, max) => value => Number.isInteger(value) && value >= min && value <= max
const bool = value => typeof value === 'boolean'
const font = value => string(200)(value) && value.trim() && !/[\n\r;{}]/.test(value)
const folder = value => string(32767)(value) && (path.isAbsolute(value) || path.win32.isAbsolute(value))
// A scope replaces the whole ordered list. Removing an override restores the
// parent's default and search roots together, without retaining stale entries.
function modelDirectories(dirs) {
  if (!Array.isArray(dirs)) return false
  const names = new Set(), paths = new Set()
  for (const entry of dirs) {
    if (!record(entry) || Object.keys(entry).length !== 2) return false
    const { name, path: dir } = entry
    if (!identifier(name) || name.length > 64 || !folder(dir) || dir !== dir.trim() || /[\x00-\x1f]/.test(dir)) return false
    const win = process.platform === 'win32' || /^[a-z]:|^\\\\/i.test(dir)
    if (win && (!/^(?:[a-z]:[\\/]|[\\/]{2}[^\\/]+[\\/][^\\/]+)/i.test(dir) || /[<>"|?*:]/.test(dir.replace(/^[a-z]:/i,'')))) return false
    const label = name.toLowerCase(), key = projectKey(dir).toLowerCase()
    if (names.has(label) || paths.has(key)) throw Error('模型目录名称或路径重复')
    names.add(label)
    paths.add(key)
  }
  return true
}
const flags = { '*': bool }
const modelRoute = value => value === 'parent' || (typeof value === 'string' && /^[^@/\s\x00-\x1f][^/\s\x00-\x1f]{0,511}\/[^\s\x00-\x1f]{1,512}$/u.test(value))
const thinkingLevel = oneOf(...require('./effort.mjs').selectors)
const schema = {
  theme: oneOf('system', 'light', 'dark'), layout: oneOf('default', 'code', 'media', 'focus'),
  fontFamily: font, monoFont: font, fontSize: range(10, 32), zoom: range(75, 150),
  lineHeight: value => Number.isFinite(value) && value >= 1.2 && value <= 2.4, autoFold: bool,
  model: { provider: identifier, id: identifier },
  subagentModel: modelRoute, compactionModel: modelRoute,
  thinkingLevel, subagentThinkingLevel: thinkingLevel, compactionThinkingLevel: thinkingLevel,
  agentName: value => identifier(value) && /^[\p{L}\p{N}_.-]+$/u.test(value), instructions: string(12000),
  tools: value => string(1024)(value) && (!value || /^[\w.-]+(?:,[\w.-]+)*$/.test(value)),
  approvalMode: oneOf('always-ask', 'always-ask-cached', 'write', 'yolo'),
  task: { maxConcurrency: range(1, 256), maxRecursionDepth: range(0, 10) },
  compaction: {
    enabled: bool, midTurnEnabled: bool, idleEnabled: bool,
    thresholdPercent: value => value === -1 || range(1, 100)(value),
    thresholdTokens: value => value === -1 || range(1, 10000000)(value),
    keepRecentTokens: range(1, 10000000),
  },
  pluginDirs: { work: folder, image: folder, video: folder, audio: folder },
  modelDirs: modelDirectories,
  plugins: { '*': { panel: bool, ai: bool, path: folder } }, mcp: flags, skills: flags, rules: flags, agents: flags,
}
const globalSchema = { ...schema, originalTurns: bool }

function validate(patch, spec = schema, prefix = '') {
  if (!record(patch)) throw Error(`配置格式无效：${prefix || '需要 JSON 对象'}`)
  for (const [key, value] of Object.entries(patch)) {
    const rule = Object.hasOwn(spec, key) ? spec[key] : spec['*']
    if (!validKey(key) || !rule) throw Error(`未知配置项：${prefix}${key}`)
    if (value === null) continue
    if (typeof rule === 'function') {
      if (!rule(value)) throw Error(`配置值无效：${prefix}${key}`)
    } else validate(value, rule, `${prefix}${key}.`)
  }
  if (!prefix && patch.model && (!patch.model.provider || !patch.model.id)) throw Error('请同时填写提供商和模型 ID')
}

// Null removes just this layer's override. Empty maps are pruned so that the UI
// never mistakes an inherited value for an explicitly configured one.
function merge(base, patch) {
  const result = { ...base }
  for (const [key, value] of Object.entries(patch)) {
    if (value === null) delete result[key]
    else if (record(value)) {
      const nested = merge(base?.[key], value)
      if (Object.keys(nested).length) result[key] = nested
      else delete result[key]
    } else result[key] = value
  }
  return result
}

function atomic(file, text) {
  fs.mkdirSync(path.dirname(file), { recursive: true })
  const tmp = `${file}.${randomUUID()}.tmp`
  try {
    fs.writeFileSync(tmp, text, { mode: 0o600 })
    fs.renameSync(tmp, file)
  } finally { fs.rmSync(tmp, { force: true }) }
}

function writeScopes(dataDir, store) {
  atomic(path.join(dataDir, 'scopes.json'), serializeScopes(store, dataDir))
}

function projectKey(cwd) {
  if (!folder(cwd)) throw Error('请选择项目文件夹')
  const win = /^[A-Za-z]:[\\/]|^\\\\/.test(cwd) || process.platform === 'win32'
  return win ? path.win32.normalize(cwd).replace(/\\+$/, '').toLowerCase() : path.resolve(cwd)
}
function sessionKey(id) {
  if (!identifier(id)) throw Error('请选择会话')
  return `sid:${id}`
}
// A folder is an optional execution default. Only unassigned legacy sessions
// consult directory-scoped settings. Tree membership is independent of cwd.
function ancestry(store, projectId) {
  const nodes = [], seen = new Set()
  while (projectId) {
    if (!identifier(projectId) || !Object.hasOwn(store.tree || {}, projectId)) throw Error('项目不存在，请刷新项目树')
    if (seen.has(projectId)) throw Error('不能把项目移到自己或子项目下')
    seen.add(projectId)
    const node = store.tree[projectId]
    nodes.push(node)
    projectId = node.parentId
  }
  return nodes
}
function membership(store, { id, projectId }) {
  return projectId === undefined ? id && store.members?.[sessionKey(id)] : projectId
}
function nodeKey(projectId) { return `project:${projectId}` }
// Installation defaults stay out of scopes.json. A saved empty list explicitly
// disables them, while resetting the global override restores them.
let defaultsRoot, localModels
function modelDefaults(dataDir) {
  const root = process.env.FORGE_PRIVATE_ROOT
  if (!root || path.relative(path.join(root, 'data'),dataDir)) return
  if (defaultsRoot !== root) {
    defaultsRoot = root
    localModels = undefined
    try {
      const dirs = require('./plugin-paths.cjs').localConfig().modelDirs
      if (dirs !== undefined) {
        if (!modelDirectories(dirs)) throw Error('需要有效的名称和绝对路径')
        if (dirs.length) localModels = dirs
      }
    } catch (error) { console.warn('未加载 forge.local.json 的 modelDirs',error.message) }
  }
  return localModels
}
function layers(store, target, dataDir) {
  const { id, cwd } = target
  const projectId = membership(store, target)
  const nodes = ancestry(store, projectId)
  const preset = store.global.modelDirs === undefined && modelDefaults(dataDir)
  const global = preset ? { ...store.global, modelDirs:preset } : store.global
  const projectLayers = nodes.length ? nodes.map(node => store.projects[nodeKey(node.id)] || {}) :
    [(cwd && store.projects[projectKey(cwd)]) || {}]
  const project = projectLayers[0]
  const ancestorConfig = projectLayers.slice(1).reverse().reduce(merge, {})
  const parentConfig = merge(global, ancestorConfig)
  const projectConfig = merge(parentConfig, project)
  const session = (id && store.sessions[sessionKey(id)]) || {}
  return { global, project, session, projectConfig, config: merge(projectConfig, session), ...(preset && { modelDirsDefault:true }),
    projectId, projectPath: nodes.map(n => n.name).reverse(), projectLayers, parentConfig, ancestorConfig }
}
function treeSnapshot(store) {
  const nodes = Object.values(store.tree || {}).map(node => {
    const chain = ancestry(store, node.id)
    return { ...node, workDir: chain.find(n => n.cwd)?.cwd, path: chain.map(n => n.name).reverse() }
  })
  return { nodes, members: store.members || {}, canAdoptParent:true }
}
function assign(store, id, projectId) {
  if (!identifier(id) || /^(?:legacy|agy):/i.test(id)) throw Error('请选择 Forge 对话')
  const members = store.members ||= {}
  if (!projectId) delete members[sessionKey(id)]
  else {
    ancestry(store, projectId)
    members[sessionKey(id)] = projectId
  }
}
function checkSiblingName(tree, key, parentId, name) {
  const normalized = name.trim().normalize().toLowerCase()
  if (Object.values(tree).some(node => node.id !== key && (node.parentId || null) === (parentId || null) &&
      node.name.normalize().toLowerCase() === normalized)) {
    throw Error('同一层已有同名文件夹，请换个名称或选择已有文件夹')
  }
}
function hasFields(value, fields) {
  return record(value) && Object.keys(value).length === fields.length && fields.every(key => Object.hasOwn(value, key))
}
function parentCreation({action, parentId, adoptParent}) {
  if (!['move','create','edit'].includes(action) || parentId !== null) {
    throw Error('adoptParent 仅适用于 parentId 为 null 的移动、新建或编辑操作')
  }
  if (!hasFields(adoptParent, ['name','cwd','adopt']) || !folder(adoptParent.cwd) ||
      !folder(adoptParent.adopt?.cwd) || projectKey(adoptParent.cwd) !== projectKey(adoptParent.adopt.cwd)) {
    throw Error('adoptParent 格式无效，父项目工作目录必须与收编目录一致')
  }
  return { action:'create', parentId:null, ...adoptParent }
}
function editTree(store, {action, projectId, name, parentId, expectedParentId, cwd, id, patch, adopt}) {
  const tree = store.tree ||= {}
  if (adopt !== undefined && (action !== 'create' || !hasFields(adopt, ['cwd','ids']) ||
      !folder(adopt.cwd) || !Array.isArray(adopt.ids))) throw Error('原项目格式无效')
  if (action === 'assign') {
    assign(store, id, projectId)
    if (patch) change(store, {id, scope:'session', patch})
    return projectId
  }
  if (action !== 'create') {
    if (!projectId) throw Error('请选择项目')
    ancestry(store, projectId)
  }
  if (action === 'move') {
    if (parentId !== null && !identifier(parentId)) throw Error('请指定有效的目标父项目或 null')
    if (expectedParentId !== null && !identifier(expectedParentId)) throw Error('必须提供有效的 expectedParentId 或 null')
    const node = tree[projectId]
    if (node.parentId !== expectedParentId) throw Error('项目父级已变化，请刷新后重试')
    if (ancestry(store, parentId).includes(node)) throw Error('不能把项目移到自己或子项目下')
    checkSiblingName(tree, projectId, parentId, node.name)
    node.parentId = parentId
    return projectId
  }
  if (action === 'remove') {
    const parent = tree[projectId].parentId
    for (const node of Object.values(tree)) if (node.parentId === projectId) node.parentId = parent
    for (const [key, owner] of Object.entries(store.members || {})) if (owner === projectId) {
      if (parent) store.members[key] = parent
      else delete store.members[key]
    }
    delete tree[projectId]
    delete store.projects[nodeKey(projectId)]
    return parent
  }
  if (!['create','edit'].includes(action)) throw Error('未知项目操作')
  if (!string(128)(name) || !name.trim() || /[\\/\x00-\x1f]/.test(name)) throw Error('项目名称不能为空或包含斜杠，最多 128 个字符')
  if (cwd && !folder(cwd)) throw Error('工作目录必须是绝对路径')
  const key = action === 'create' ? randomUUID() : projectId
  checkSiblingName(tree, key, parentId, name)
  tree[key] = { id:key, name:name.trim(), parentId:parentId || null, cwd:cwd || '' }
  ancestry(store, key)
  if (adopt) {
    const prior = store.projects[projectKey(adopt.cwd)]
    if (prior) store.projects[nodeKey(key)] = prior
    for (const sid of adopt.ids) {
      if (membership(store, {id:sid})) throw Error('对话所属项目已变化，请刷新后重试')
      assign(store, sid, key)
    }
  }
  return key
}
function snapshot(store, target, dataDir) {
  return { ...layers(store, target, dataDir), templates: [...store.templates, ...defaults] }
}
function change(store, target) {
  const { scope, patch, id, cwd } = target
  if (patch !== null) validate(patch, scope === 'global' ? globalSchema : schema)
  const update = current => patch === null ? {} : merge(current, patch)
  if (scope === 'global') store.global = update(store.global)
  else {
    if (scope !== 'session' && scope !== 'project') throw Error('请选择全局、项目或会话设置')
    const map = scope === 'session' ? store.sessions : store.projects
    const projectId = membership(store, target)
    const key = scope === 'session' ? sessionKey(id) : projectId ? nodeKey(projectId) : projectKey(cwd)
    const value = update(map[key])
    if (Object.keys(value).length) map[key] = value
    else delete map[key]
  }
}

// A single daemon serializes the read/modify/rename sequence for every window.
module.exports = function scopes({ dataDir, broadcast, pluginInUse, editFuseProject, storage }) {
  function save(store, event, projectEdits = []) {
    const rollbacks = []
    try {
      for (const [target, projectId] of projectEdits) {
        const undo = editFuseProject?.(target, projectId)
        if (typeof undo === 'function') rollbacks.push(undo)
      }
      writeScopes(dataDir, store)
    } catch (error) {
      const errors = [error]
      for (const undo of rollbacks.reverse()) {
        try { undo() } catch (failure) { errors.push(failure) }
      }
      if (errors.length > 1) throw new AggregateError(errors, `项目回滚失败：${error.message}`)
      throw error
    }
    broadcast(event)
  }
  return {
    projectTree() { return treeSnapshot(read(dataDir)) },
    // Only migrate a live entry from the old window's draftSessions list.
    // A membership alone can outlive deletion and must never recreate a chat.
    async restoreEmptyConversation({id,cwd,updated,title,fresh,source,file}) {
      if(!storage?.primary || fresh!==true || source!=='omp' || file!=null || !folder(cwd) ||
          !Number.isSafeInteger(updated) || updated<=0 || require('./conversation-bundle.cjs').uuid(id)!==id)throw Error('无效的旧空对话')
      const store=read(dataDir),projectId=membership(store,{id})
      if(projectId)ancestry(store,projectId)
      return storage.createEmpty({id,cwd,created:updated,title:typeof title==='string'?title.trim().slice(0,128):''},{restore:true})
    },
    async createEmptyConversation({cwd,projectId,template,title}, id=randomUUID()) {
      if(!storage?.primary)throw Error('当前后台尚未启用 SQLite 主存储')
      if(!folder(cwd)||!fs.statSync(cwd,{throwIfNoEntry:false})?.isDirectory())throw Error('请选择有效的工作目录')
      const store=read(dataDir), key=sessionKey(id)
      if(projectId!=null) {
        if(!identifier(projectId))throw Error('请选择有效的项目')
        ancestry(store,projectId)
      }
      if(store.members?.[key] || store.sessions[key])throw Error('对话标识已存在')
      if(projectId)assign(store,id,projectId)
      if(template)change(store,{id,scope:'session',patch:template})
      const scoped=!!(projectId||template)
      // Only publish the new member after its history is durable. A failed
      // write must not erase concurrent changes to other projects or sessions.
      if(scoped)writeScopes(dataDir, store)
      let row
      try {
        row=await storage.createEmpty({id,cwd,created:Date.now(),title:typeof title==='string'?title.trim().slice(0,128):''})
      } catch(error) {
        if(scoped) {
          const current=read(dataDir)
          delete current.members?.[key]
          delete current.sessions[key]
          writeScopes(dataDir, current)
        }
        throw error
      }
      if(scoped)broadcast({type:'scopeChanged',scope:'project',tree:true,id,projectId:row.projectId})
      broadcast({type:'reloadList'})
      return row
    },
    projectEdit(target) {
      const store = read(dataDir)
      const edits = []
      let adoptedParentId
      if (Object.hasOwn(target, 'adoptParent')) {
        const parent = parentCreation(target)
        // A directory group can't be its own parent. Distinct projects may
        // share a working directory, including future unassigned sessions.
        if (folder(target.adopt?.cwd) && projectKey(target.adopt.cwd) === projectKey(parent.cwd)) {
          throw Error('不能将同一目录分组同时用作上级和子项目')
        }
        adoptedParentId = editTree(store, parent)
        edits.push([parent, adoptedParentId])
        const {adoptParent, ...operation} = target
        target = { ...operation, parentId:adoptedParentId }
      }
      const projectId = editTree(store, target)
      edits.push([target, projectId])
      const result = { ...treeSnapshot(store), projectId }
      if (adoptedParentId) result.adoptedParentId = adoptedParentId
      save(store, {type:'scopeChanged', scope:'project', tree:true, id:target.id, projectId}, edits)
      return result
    },
    async pluginUninstall({path:dir}) {
      const result = await require('./plugin-install.cjs').uninstallCopy(dir, dataDir, pluginInUse)
      const store = read(dataDir)
      // Keep the path pinned but revoke grants in every layer. Neither a
      // same-name fallback nor a later reinstall should regain prior access.
      for (const config of scopeConfigs(store)) {
        const state = config?.plugins?.[result.id]
        if (!state?.path || path.relative(state.path, result.path)) continue
        state.ai = state.panel = false
      }
      save(store, {type:'scopeChanged', scope:'global'})
      return result
    },
    scopeGet(target = {}) { return snapshot(read(dataDir), target, dataDir) },
    scopeUpdate(target) {
      const store = read(dataDir)
      change(store, target)
      const result = snapshot(store, target, dataDir)
      const { scope, id, cwd } = target
      save(store, { type: 'scopeChanged', scope, id, cwd, projectId:result.projectId })
      return result
    },
    scopePreview(target) {
      const store = read(dataDir)
      const { scope, id, to } = target
      const before = layers(store, target, dataDir)
      if (Object.hasOwn(target, 'toProjectId')) {
        return {before:before.config, after:layers(store,{id,cwd:to || target.cwd,projectId:target.toProjectId},dataDir).config}
      }
      if (to !== undefined) {
        if (!folder(to)) throw Error('目标项目路径无效')
        return { before: before.config, after: layers(store, { id, cwd: to }, dataDir).config }
      }
      // A template preview may precede allocation of the new session ID.
      if (scope === 'session' && !id) {
        validate(target.patch)
        return { before: before.config, after: merge(before.config, target.patch) }
      }
      change(store, target)
      const after = layers(store, target, dataDir)
      const key = scope === 'global' ? 'global' : scope === 'project' ? 'projectConfig' : 'config'
      return { before: before[key], after: after[key] }
    },
    scopeMigrate({ id, sid }) {
      if (!sid || id === sid) return false
      const store = read(dataDir)
      const oldKey = sessionKey(id), key = sessionKey(sid)
      if (!store.sessions[oldKey] && !store.members?.[oldKey]) return false
      if (store.members?.[oldKey]) {
        store.members[key] ||= store.members[oldKey]
        delete store.members[oldKey]
      }
      if (store.sessions[oldKey]) store.sessions[key] = merge(store.sessions[oldKey], store.sessions[key] || {})
      delete store.sessions[oldKey]
      save(store, { type: 'scopeChanged', scope: 'session', id: sid, tree:!!store.members?.[key] })
      return true
    },
    scopeTemplateSave({ name, config, cwd }) {
      if (!string(64)(name) || !name.trim()) throw Error('请填写模板名称，最多 64 个字符')
      if (cwd && !folder(cwd)) throw Error('模板的工作目录无效')
      validate(config)
      const store = read(dataDir)
      const template = { id: randomUUID(), name: name.trim(), config: merge({}, config), cwd: cwd || '' }
      if ([...defaults, ...store.templates].some(t => t.name === template.name)) throw Error('已有同名模板')
      store.templates.unshift(template)
      save(store, { type: 'scopeTemplates' })
      return template
    },
    scopeTemplateDelete({ templateId }) {
      const store = read(dataDir)
      const index = store.templates.findIndex(t => t.id === templateId)
      if (index < 0) throw Error('找不到可删除的自定义模板')
      store.templates.splice(index, 1)
      save(store, { type: 'scopeTemplates' })
    },
  }
}

module.exports.forkScope = async (dataDir,source,id,publish) => {
  const store=read(dataDir), key=sessionKey(id), parent=sessionKey(source)
  const projectId=membership(store,{id:source})??null
  const session=store.sessions[parent]
  if(!projectId&&!session)return {...await publish(null),projectId:null}
  if(store.members?.[key]||store.sessions[key])throw Error('对话标识已存在')
  if(projectId)assign(store,id,projectId)
  if(session)store.sessions[key]=session
  writeScopes(dataDir, store)
  try {return {...await publish(projectId),projectId}}
  catch(error) {
    const current=read(dataDir)
    delete current.members?.[key]
    delete current.sessions[key]
    writeScopes(dataDir, current)
    throw error
  }
}
module.exports.resolve = ({ dataDir, ...target }) => {
  const { global, config } = layers(read(dataDir), target, dataDir)
  config.originalTurns = global.originalTurns === true
  // A parent route inherits its live effort, even if an ancestor pinned a level.
  if (!config.subagentModel || config.subagentModel === 'parent') delete config.subagentThinkingLevel
  if (!config.compactionModel || config.compactionModel === 'parent') delete config.compactionThinkingLevel
  return config
}
module.exports.projectChain = (dataDir, target) => {
  const store = read(dataDir)
  return ancestry(store, membership(store, target)).reverse().map(n => n.id)
}
module.exports.inProject = (dataDir, id, cwd) => {
  const store = read(dataDir)
  const owner = membership(store, {id})
  return row => membership(store, row) === owner && (!!owner || !path.relative(row.cwd, cwd))
}

// createEmpty writes exactly one JSONL header. Never scan a long history to
// decide whether the launch may override the native session's saved effort.
module.exports.isEmptyJournal = (file, id) => {
  if (!file || fs.statSync(file).size > 65536) return false
  try {
    const header = JSON.parse(fs.readFileSync(file, 'utf8'))
    return header?.type === 'session' && header.id === id
  } catch { return false }
}

// Overlay files are immutable: workers can reload their own settings without
// inheriting changes made in another session or mutating a user's OMP config.
module.exports.args = (config, dataDir) => {
  const { task, compactionModel, instructions, tools, approvalMode, agentName } = config
  // A remote compact, handoff or pruning pass would bypass the selected summarizer.
  const compaction = compactionModel && compactionModel !== 'parent'
    ? {...config.compaction, methodOrder:['soft']} : config.compaction
  const args = []
  // OMP restores a journal's selected model before consulting the default role.
  // An explicit --model would override that choice on every cold resume.
  const modelRoles = {}
  if (config.model?.id) modelRoles.default = `${config.model.provider}/${config.model.id}`
  if (config.fuseTaskModel) modelRoles.task = config.fuseTaskModel
  const hasRoles = Object.keys(modelRoles).length > 0
  if (task || compaction || hasRoles) {
    const overlay = JSON.stringify({ task, compaction, ...(config.fuseCaptain?{tools:{commands:false}}:{}),
      ...(hasRoles ? {modelRoles} : {}) })
    const digest = createHash('sha256').update(overlay).digest('hex')
    const file = path.resolve(dataDir, 'overlays', `${digest}.yml`)
    if (!fs.existsSync(file)) atomic(file, overlay)
    args.push('--config', file)
  }
  if (instructions) args.push('--append-system-prompt', `revar_forge 指令\n${instructions}`)
  if (agentName) args.push('--agent-name', agentName)
  if (tools) args.push('--tools', tools)
  args.push('--approval-mode', approvalMode || 'yolo')
  return args
}
