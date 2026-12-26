'use strict'

const test = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const path = require('node:path')
const os = require('node:os')
const YAML = require('yaml')
const profileShare = require('./profile-share.cjs')
const scopes = require('./scopes.cjs')
const resources = require('./omp-resources.cjs')

function put(root, name, content) {
  const file = path.join(root, name)
  fs.mkdirSync(path.dirname(file), { recursive: true })
  fs.writeFileSync(file, content)
  return file
}
const read = (root, name) => fs.readFileSync(path.join(root, name), 'utf8')
const exists = (root, name) => fs.existsSync(path.join(root, name))
const store = global => JSON.stringify({ global, projects: { repo: { instructions: '项目不分享' } },
  sessions: { 'sid:chat': { instructions: '会话不分享' } }, templates: [{ name: '模板不分享' }] })
function profile(t) {
  const root = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'forge-share-')))
  t.after(() => fs.rmSync(root, { recursive: true, force: true }))
  const agent = path.join(root, '私有目录', 'agent'), dataDir = path.join(root, '数据 data')
  fs.mkdirSync(agent, { recursive: true })
  fs.mkdirSync(dataDir)
  return { root, agent, dataDir, run: (request, call) => profileShare({ agent, dataDir, request, call }) }
}
const bundle = (...sections) => JSON.stringify({ format: 'revar-forge-profile', version: 1, sections })
const resource = (id, text) => ({ id, files: [{ path: id, text }] })
const setting = (id, value) => ({ id, value })
const ids = preview => preview.items.map(item => item.id)
const incoming = (p, ...sections) => p.run({ action: 'previewImport', text: bundle(...sections) })
const accept = (preview, options = {}) => ({ action: 'import', token: preview.token, sections: ids(preview), ...options })
const prompt = 'APPEND_SYSTEM.md'

test('逐项分享个人文本、扩展目录、技能脚本和安全偏好，预览与导出同一份内容', async t => {
  const { agent, dataDir, run } = profile(t)
  put(agent, prompt, '先读任务。')
  put(agent, 'agents/助手.md', '---\nname: 助手\n---\n请审查。')
  put(agent, 'extensions/helper/index.ts', "export { default } from './src/read.js'\n")
  put(agent, 'extensions/helper/src/read.js', 'export default function read() {}')
  put(agent, 'skills/整理 文档/SKILL.md', '---\ndescription: 整理文档\n---\n运行 scripts/整理.py')
  put(agent, 'skills/整理 文档/scripts/整理.py', '#!/usr/bin/env python\nprint("整理")\n')
  for (const file of ['models.yml', 'auth.json', 'sessions/notes.md', 'managed-skills/hidden/SKILL.md',
    'skills/整理 文档/.env', 'skills/整理 文档/history.txt', 'skills/整理 文档/credentials.py', 'skills/整理 文档/cache/summary.md',
    'skills/整理 文档/index.sqlite', 'extensions/helper/node_modules/demo/index.js', 'extensions/helper/package.json']) put(agent, file, '不分享')
  for (const file of [...resources.DEFAULT_EXTENSIONS, ...resources.PROTECTED_EXTENSIONS, ...resources.OPT_IN_EXTENSIONS]) {
    put(agent, 'extensions/' + file, '不分享')
  }
  put(dataDir, 'scopes.json', store({ instructions: '全局指令', originalTurns: true, model: { provider: '不分享' },
    task: { maxRecursionDepth: 0 }, subagentModel: 'vendor/child', compactionModel: 'vendor/group/model', compaction: { enabled: false },
    subagentThinkingLevel: 'high', compactionThinkingLevel: 'off',
    approvalMode: 'yolo', pluginDirs: { work: 'Z:/不分享' } }))
  put(agent, 'config.yml', `providers: {demo: {apiKey: 不分享}}
task: {maxConcurrency: 7, crossInstance: true, agentModelOverrides: {task: 不分享}}
compression: {enabled: true, reserveTokens: 2000}
compaction: {methodOrder: [soft], summaryMaxTokens: 1500, thresholdPercent: 75, secret: 不分享}
`)
  const view = await run({ action: 'previewExport' })
  assert.deepEqual(ids(view).sort(), [prompt, 'agents/助手.md', 'extensions/helper', 'skills/整理 文档',
    'forge.instructions', 'forge.originalTurns', 'forge.subagentModel', 'forge.compactionModel', 'forge.compaction.enabled',
    'forge.subagentThinkingLevel', 'forge.compactionThinkingLevel',
    'forge.task.maxRecursionDepth', 'fomp.task.maxConcurrency', 'fomp.compression.enabled', 'fomp.compression.reserveTokens',
    'fomp.compaction.methodOrder', 'fomp.compaction.summaryMaxTokens', 'fomp.compaction.thresholdPercent'].sort())
  assert.deepEqual(view.items.filter(item => item.code).map(item => item.id).sort(), ['extensions/helper', 'skills/整理 文档'])
  assert.match(view.items.find(item => item.kind === 'skill').preview, /print\("整理"\)/)
  assert.doesNotMatch(JSON.stringify(view), /不分享|yolo|crossInstance/)
  assert.ok(view.warnings.some(line => line.includes('白名单')))
  put(agent, prompt, '预览之后改过')
  const { text, count } = await run({ action: 'export', token: view.token, sections: ids(view).filter(id => id !== 'forge.instructions') })
  assert.equal(count, ids(view).length - 1)
  assert.doesNotMatch(text, /全局指令|不分享|yolo|crossInstance|预览之后改过|scopes\.json|config\.yml/)
  assert.match(text, /先读任务/)
  const other = profile(t)
  const preview = await other.run({ action: 'previewImport', text })
  const result = await other.run(accept(preview, { allowCode: true }))
  assert.equal(result.count, count)
  assert.equal(read(other.agent, 'skills/整理 文档/scripts/整理.py'), read(agent, 'skills/整理 文档/scripts/整理.py'))
  assert.equal(read(other.agent, 'extensions/helper/src/read.js'), read(agent, 'extensions/helper/src/read.js'))
  assert.deepEqual(YAML.parse(read(other.agent, 'config.yml')), { task: { maxConcurrency: 7 }, compression: { enabled: true, reserveTokens: 2000 },
    compaction: { methodOrder: ['soft'], summaryMaxTokens: 1500, thresholdPercent: 75 } })
  assert.deepEqual(scopes.resolve({ dataDir: other.dataDir }), { originalTurns: true, subagentModel: 'vendor/child', compactionModel: 'vendor/group/model',
    subagentThinkingLevel: 'high', compactionThinkingLevel: 'off',
    compaction: { enabled: false }, task: { maxRecursionDepth: 0 } })
})

test('准确标记冲突，只有选择的叶字段进入后台，未选项和并行修改保留，备份原件与新增清单', async t => {
  const p = profile(t)
  const oldYaml = '# 备注保留\ntask:\n  maxConcurrency: 4\n  maxRecursionDepth: 2\nproviders: {demo: {apiKey: keep-this}}\n'
  put(p.agent, 'config.yml', oldYaml)
  put(p.agent, prompt, '原指令')
  put(p.dataDir, 'scopes.json', store({ task: { maxConcurrency: 3 }, theme: 'dark', instructions: '保持原样' }))
  const view = await incoming(p, resource(prompt, '新指令'), resource('agents/新增.md', '助手'),
    setting('fomp.task.maxConcurrency', 7), setting('fomp.task.maxRecursionDepth', 2),
    setting('forge.task.maxConcurrency', 6), setting('forge.instructions', '不要导入'), resource('extensions/extra.ts', 'export default 1'))
  assert.deepEqual(view.items.filter(item => item.conflict).map(item => item.id),
    [prompt, 'fomp.task.maxConcurrency', 'forge.task.maxConcurrency', 'forge.instructions'])
  assert.doesNotMatch(JSON.stringify(view), /keep-this|原指令|保持原样/)
  assert.equal(exists(p.dataDir, 'profile-backups'), false)
  const sections = ids(view).filter(id => id !== 'forge.instructions' && !id.startsWith('extensions/'))
  await assert.rejects(p.run(accept(view, { sections })), /覆盖/)
  assert.equal(read(p.agent, prompt), '原指令')
  assert.equal(exists(p.agent, 'agents/新增.md'), false)
  const events = [], api = scopes({ dataDir: p.dataDir, broadcast: e => events.push(e) })
  api.scopeUpdate({ scope: 'global', patch: { task: { maxRecursionDepth: 1 } } })
  const original = read(p.dataDir, 'scopes.json')
  const { backupDir } = await p.run(accept(view, { sections, overwrite: true }), (method, params) => api[method](params))
  assert.equal(events.length, 2)
  assert.equal(read(p.agent, prompt), '新指令')
  assert.equal(read(p.agent, 'agents/新增.md'), '助手')
  assert.equal(exists(p.agent, 'extensions/extra.ts'), false)
  assert.deepEqual(JSON.parse(read(p.dataDir, 'scopes.json')), JSON.parse(store({ task: { maxConcurrency: 6, maxRecursionDepth: 1 }, theme: 'dark', instructions: '保持原样' })))
  assert.match(read(p.agent, 'config.yml'), /# 备注保留/)
  assert.deepEqual(YAML.parse(read(p.agent, 'config.yml')), { task: { maxConcurrency: 7, maxRecursionDepth: 2 }, providers: { demo: { apiKey: 'keep-this' } } })
  assert.equal(read(backupDir, 'data/scopes.json'), original)
  assert.equal(read(backupDir, 'agent/config.yml'), oldYaml)
  assert.equal(read(backupDir, 'agent/' + prompt), '原指令')
  assert.deepEqual(JSON.parse(read(backupDir, 'manifest.json')).created, ['agent/agents/新增.md'])
  await assert.rejects(p.run(accept(view, { sections, overwrite: true })), /预览已失效/)
})

test('导出预览与错误消息不会泄露被拒绝的凭据、历史、二进制和私人绝对路径', async t => {
  const p = profile(t)
  const sensitive = ['sk-example-private', 'Bearer example-private', 'access_token: example-private', '密钥：example-private',
    '-----BEGIN PRIVATE KEY-----\nexample-private', 'https://user:example-private@host.invalid/', 'C:\\Users\\example-private\\file',
    'Z:/工作/example-private', '\\\\share\\example-private', '/home/example-private/project', '/Users/example-private',
    'file:///example-private', 'D%3A%5Cexample-private', '{"role":"user","content":"example-private"}', 'example-private\x00',
    'example-private@personal-mail.com', 'https://user:example-private@example.com', 'https://10.1.2.3:9443/example-private',
    'ws://172.31.1.2/example-private', '192.168.0.1:3000', 'http://[fd00::12]/example-private']
  for (const [i, text] of sensitive.entries()) put(p.agent, `agents/person-${i}.md`, text)
  put(p.agent, 'agents/binary.md', Buffer.from([0xfe, 0xff, 0xf0]))
  put(p.agent, prompt, 'API_KEY=example-private')
  put(p.agent, 'config.yml', 'task: [example-private')
  put(p.dataDir, 'scopes.json', store({ instructions: 'password=example-private', subagentModel: 'https://example-private' }))
  put(p.agent, 'agents/ok.md', '公开文档 https://example.org/help/index.html 联系方式 user@example.com')
  const view = await p.run({ action: 'previewExport' })
  assert.deepEqual(ids(view), ['agents/ok.md'])
  assert.match(view.warnings.join('\n'), /凭据/)
  assert.doesNotMatch(JSON.stringify(view), /example-private/)
  for (const text of sensitive) await assert.rejects(incoming(p, resource(prompt, text)), /凭据/)
  await assert.rejects(p.run({ action: 'previewImport', text: 'example-private' }), error => !error.message.includes('example-private'))
})

test('个人硬件偏好与 FOMP 模型映射逐项预览，空闲顺序可为空，未知或危险的路由不会泄漏', async t => {
  const p = profile(t), other = profile(t)
  const instructions = '本机 24 核 48 线程。独立 CPU 批处理优先用 24 个进程，不超过工作项数，避免嵌套并行。'
  put(p.agent, prompt, instructions)
  put(p.agent, 'config.yml', `task:
  agentModelOverrides:
    scout: '@default'
    reviewer: 'vendor-x/group-x/model.v2'
    unsafe: 'D:/hidden-location'
    secret: 'vendor-x/hidden-location'
compaction:
  idleMethodOrder: []
  modelThresholds:
    vendor-x/x-x-0-0: 256000
    vendor-x/x-x-0-1: 256000
    vendor-x/x-x-0-2: 256000
    vendor-x/hidden-location: 'not a number'
    'https://hidden-location': 256000
`)
  const view = await p.run({ action: 'previewExport' })
  const agentKey = 'fomp.task.agentModelOverrides.', threshold = 'fomp.compaction.modelThresholds.'
  const item = id => view.items.find(row => row.id === id)
  assert.equal(item(prompt).preview, instructions)
  assert.equal(item(agentKey + 'scout').label, 'FOMP · 子代理模型覆盖 · scout')
  assert.equal(item(agentKey + 'reviewer').preview, 'vendor-x/group-x/model.v2')
  assert.equal(item('fomp.compaction.idleMethodOrder').preview, '[]')
  assert.equal(item(threshold + 'vendor-x/x-x-0-2').label, 'FOMP · 模型压缩阈值 · vendor-x/x-x-0-2')
  assert.doesNotMatch(JSON.stringify(view), /hidden-location/)
  assert.match(view.warnings.join('\n'), /不安全/)
  const sections = [agentKey + 'scout', 'fomp.compaction.idleMethodOrder', threshold + 'vendor-x/x-x-0-1']
  const { text } = await p.run({ action: 'export', token: view.token, sections })
  put(other.agent, 'config.yml', `task: {agentModelOverrides: {scout: '@parent', task: '@default'}}
compaction: {idleMethodOrder: [soft], modelThresholds: {vendor-x/x-x-0-0: 5000}}`)
  const pending = await other.run({ action: 'previewImport', text })
  assert.deepEqual(pending.items.filter(item => item.conflict).map(item => item.id), sections.slice(0, 2))
  await other.run(accept(pending, { overwrite: true }))
  assert.deepEqual(YAML.parse(read(other.agent, 'config.yml')), { task: { agentModelOverrides: { scout: '@default', task: '@default' } },
    compaction: { idleMethodOrder: [], modelThresholds: { 'vendor-x/x-x-0-0': 5000, 'vendor-x/x-x-0-1': 256000 } } })
  for (const [key, value] of [[agentKey + '__proto__', '@default'], [agentKey + 'task', 'vendor/../../bad'],
    [agentKey + 'task', 'sk-very-private/key'], [threshold + 'vendor/token', 1234], [threshold + 'vendor/id', 0],
    [threshold + 'C:/private', 1234], [threshold + 'vendor/role', '256000'], ['fomp.compaction.idleMethodOrder', ['unknown']]]) {
    await assert.rejects(incoming(other, setting(key, value)), /配置|标识|阈值/)
  }
})

test('严格拒绝非白名单结构、伪造字段、设备名、受管扩展和冲突路径', async t => {
  const p = profile(t)
  const skill = (...paths) => ({ id: 'skills/demo', files: ['skills/demo/SKILL.md', ...paths].map(path => ({ path, text: '正文' })) })
  for (const id of ['../escape.ts', 'agents/../escape.md', 'agents/C:extra.md', 'agents/NUL.md', 'agents/COM1 .md',
    'agents\\escape.md', 'agents/foo.md:stream', 'agents/foo.md.', 'extensions/FORGE-COMPACTION.TS',
    'extensions/settings-zh.ts', 'config.yml', 'scopes.json', 'skills/demo/SKILL.md']) {
    await assert.rejects(incoming(p, resource(id, 'text')), /路径|分享/)
  }
  for (const part of ['../demo.py', 'sub\\file.sh', 'scripts/.env', 'cache/index.ts', 'secrets.md', 'CON.txt', 'a//b.md', 'data.db', 'app.exe']) {
    await assert.rejects(incoming(p, skill(`skills/demo/${part}`)), /路径/)
  }
  for (const item of [setting('forge.approvalMode', 'yolo'), setting('fomp.task.crossInstance', true), setting('forge.task.maxConcurrency', 0),
    setting('forge.compactionModel', 'vendor/../x'), setting('fomp.compaction.methodOrder', ['soft', 'arbitrary']),
    setting('forge.subagentThinkingLevel', 'unknown'), setting('forge.compactionThinkingLevel', 'inherit'),
    setting('fomp.__proto__.bad', true), { ...resource('extensions/demo.ts', 'code'), code: false },
    { ...skill(), files: [{ path: 'skills/other/SKILL.md', text: '正文' }] }]) await assert.rejects(incoming(p, item), /配置|文件|目录/)
  await assert.rejects(incoming(p, skill('skills/demo/skill.md')), /冲突/)
  await assert.rejects(incoming(p, skill('skills/demo/x.md', 'skills/demo/x.md/file.sh')), /冲突/)
  await assert.rejects(incoming(p, resource(prompt, 'one'), resource(prompt, 'two')), /重复/)
  await assert.rejects(incoming(p, resource(prompt, '好'.repeat(180000))), /512 KiB/)
  await assert.rejects(p.run({ action: 'previewImport', text: ' '.repeat(4194305) }), /4 MiB/)
  assert.deepEqual(fs.readdirSync(p.agent), [])
})

test('确认绑定预览、配置目录和授权；返回对象与新请求均不能改变代码内容或绕过许可', async t => {
  const p = profile(t), other = profile(t)
  const id = 'extensions/demo.ts'
  const view = await incoming(p, resource(id, 'export default 1'))
  view.items[0].code = false
  view.items[0].preview = 'export default 2'
  await assert.rejects(other.run(accept(view, { allowCode: true })), /失效/)
  await assert.rejects(p.run(accept(view, { allowCode: 'true' })), /代码/)
  await assert.rejects(p.run(accept(view, { sections: [prompt] })), /未经预览/)
  await assert.rejects(p.run(accept(view, { sections: [id, id] })), /重复/)
  await assert.rejects(p.run({ ...accept(view), action: 'export' }), /失效/)
  assert.equal(exists(p.agent, id), false)
  await p.run(accept(view, { allowCode: true, text: bundle(resource(id, 'export default 2')) }))
  assert.equal(read(p.agent, id), 'export default 1')
})

test('拒绝目录联接、硬链接、预览后替换的父目录及指向外部的备份目录', async t => {
  const p = profile(t)
  const link = process.platform === 'win32' ? 'junction' : 'dir'
  const other = path.join(p.root, 'outside')
  const outside = put(other, 'x.md', '外部文件')
  const agents = path.join(p.agent, 'agents')
  fs.symlinkSync(other, agents, link)
  fs.linkSync(outside, path.join(p.agent, prompt))
  const view = await p.run({ action: 'previewExport' })
  assert.deepEqual(view.items, [])
  await assert.rejects(incoming(p, resource(prompt, 'new')), /链接/)
  await assert.rejects(incoming(p, resource('agents/x.md', 'new')), /链接/)
  fs.unlinkSync(agents)
  const item = resource('agents/x.md', 'new')
  const pending = await incoming(p, item)
  fs.symlinkSync(other, agents, link)
  await assert.rejects(p.run(accept(pending, { overwrite: true })), /链接/)
  fs.unlinkSync(agents)
  fs.symlinkSync(other, path.join(p.dataDir, 'profile-backups'), link)
  await assert.rejects(p.run(accept(await incoming(p, item))), /链接/)
  assert.equal(fs.readFileSync(outside, 'utf8'), '外部文件')
  assert.deepEqual(fs.readdirSync(other), ['x.md'])
})

test('预览后变更的目标不允许强制覆盖；无效或存在引用的原配置不会被重建', async t => {
  const p = profile(t)
  const items = [resource(prompt, '新指令'), setting('fomp.task.maxConcurrency', 3)]
  const pending = await incoming(p, ...items)
  put(p.agent, 'config.yml', 'task: {maxConcurrency: 1}')
  await assert.rejects(p.run(accept(pending, { overwrite: true })), /变化/)
  const updated = await incoming(p, ...items)
  put(p.agent, prompt, '刚刚添加')
  await assert.rejects(p.run(accept(updated, { overwrite: true })), /变化/)
  assert.equal(read(p.agent, prompt), '刚刚添加')
  assert.equal(read(p.agent, 'config.yml'), 'task: {maxConcurrency: 1}')
  for (const text of ['task: [1, 2]', 'task: &t {maxConcurrency: 2}\nother: *t\n', 'task: {secret: private-parse-error']) {
    put(p.agent, 'config.yml', text)
    await assert.rejects(incoming(p, ...items), /结构异常|不是对象/)
    assert.equal(read(p.agent, 'config.yml'), text)
  }
  put(p.dataDir, 'scopes.json', '{"global":{}}')
  await assert.rejects(incoming(p, setting('forge.originalTurns', true)), /结构异常/)
  assert.equal(exists(p.dataDir, 'profile-backups'), false)
})

test('后台拒绝写入时撤回此前导入的文件并保留可恢复备份', async t => {
  const p = profile(t)
  put(p.agent, prompt, '旧指令')
  const pending = await incoming(p, resource(prompt, '新指令'), resource('agents/new.md', '新代理'), setting('forge.originalTurns', true))
  const disconnected = profile(t)
  put(disconnected.dataDir, 'scopes.json', 'invalid')
  const api = scopes({ dataDir: disconnected.dataDir })
  await assert.rejects(p.run(accept(pending, { overwrite: true }), (method, params) => api[method](params)), /回滚/)
  assert.equal(read(p.agent, prompt), '旧指令')
  assert.equal(exists(p.agent, 'agents/new.md'), false)
  assert.equal(exists(p.dataDir, 'scopes.json'), false)
  const dir = path.join(p.dataDir, 'profile-backups')
  const [backup] = fs.readdirSync(dir)
  assert.equal(read(path.join(dir, backup), 'agent/' + prompt), '旧指令')
})
