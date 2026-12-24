'use strict'
const test = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')
const {detectArchiveSources, hermesHome} = require('./archive-sources.cjs')

const none = {'omp-legacy':false, agy:false, hermes:false}
const all = {'omp-legacy':true, agy:true, hermes:true}
const id = '11111111-2222-3333-4444-555555555555'

function fixture(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'forge-sources-'))
  t.after(() => fs.rmSync(root, {recursive:true, force:true}))
  const home = path.join(root, 'user')
  const legacyAgent = path.join(home, '.omp', 'agent')
  // No inherited PATH, user profile, redirected archive or system installation directories.
  const env = {LOCALAPPDATA:path.join(root, 'local'), APPDATA:path.join(root, 'roaming'),
    ProgramFiles:path.join(root, 'programs'), Path:''}
  const detect = (agent = legacyAgent) => detectArchiveSources({legacyAgent:agent, env, home})
  function put(...parts) {
    const file = path.join(...parts)
    fs.mkdirSync(path.dirname(file), {recursive:true})
    fs.writeFileSync(file, 'fixture')
    return file
  }
  return {root, home, legacyAgent, env, detect, put}
}

test('缺失和空目录不创建档案或显示来源，内置 FOMP 与私有会话不算原版', t => {
  const {root, home, legacyAgent, env, detect, put} = fixture(t)
  assert.deepEqual(detect(), none)
  assert.deepEqual(fs.readdirSync(root), [])
  env.FORGE_CONFIG_ROOT = path.join(root, 'portable', 'home', '.omp')
  const agent = path.join(env.FORGE_CONFIG_ROOT, 'agent')
  put(agent, 'sessions', 'project', 'private.jsonl')
  env.FORGE_OMP = put(root, 'runtime', 'omp', 'fomp.exe')
  env.Path = path.dirname(env.FORGE_OMP)
  const agy = path.join(home, '.gemini', 'antigravity')
  for (const dir of [path.join(legacyAgent, 'sessions', 'empty'), path.join(agy, 'brain', id, 'memo_files'),
    path.join(agy, 'conversations'), path.join(env.LOCALAPPDATA, 'hermes', 'state.db'), path.join(home, '.hermes')]) {
    fs.mkdirSync(dir, {recursive:true})
  }
  put(legacyAgent, 'sessions', 'empty', 'other.json')
  assert.deepEqual(detect(), none)
  assert.deepEqual(detect(agent), none)
})

test('按独立版外部 agent 和重定向的归档检测，不打开日志和数据库', t => {
  const {root, home, env, detect, put} = fixture(t)
  const external = path.join(root, 'external', 'agent')
  put(external, 'sessions', 'project', 'entry.jsonl')
  env.FORGE_AGY_ARCHIVE = path.join(root, 'moved-agy')
  env.HERMES_HOME = '%LOCALAPPDATA%/moved-hermes'
  put(home, '.gemini', 'antigravity', 'conversation_summaries.db')
  put(env.LOCALAPPDATA, 'hermes', 'state.db')
  assert.deepEqual(detect(), none)
  assert.equal(hermesHome(env, home), path.join(env.LOCALAPPDATA, 'moved-hermes'))
  put(env.FORGE_AGY_ARCHIVE, 'conversation_summaries.db')
  put(env.LOCALAPPDATA, 'moved-hermes', 'state.db')
  assert.deepEqual(detect(external), all)
})

test('Hermes 优先显式目录，其次 Windows 默认数据库，并能找到旧版用户目录', t => {
  const {home, env, detect, put} = fixture(t)
  const local = path.join(env.LOCALAPPDATA, 'hermes')
  assert.equal(hermesHome(env, home), local)
  put(home, '.hermes', 'state.db')
  assert.equal(hermesHome(env, home), path.join(home, '.hermes'))
  assert.deepEqual(detect(), {...none, hermes:true})
  put(local, 'state.db')
  assert.equal(hermesHome(env, home), local)
  env.HERMES_DESKTOP_USER_DATA_DIR = path.join(home, 'custom desktop')
  assert.equal(hermesHome(env, home), path.join(home, 'custom desktop', 'hermes-home'))
  env.HERMES_HOME = ' ~/my profile '
  assert.equal(hermesHome(env, home), path.join(home, 'my profile'))
  assert.equal(detect().hermes, false)
})

test('Antigravity 仅有独立备忘录或单会话数据库也能被识别', t => {
  const {root, home, env, detect, put} = fixture(t)
  put(home, '.gemini', 'antigravity', 'brain', id, 'memo.json')
  assert.deepEqual(detect(), {...none, agy:true})
  env.FORGE_AGY_ARCHIVE = path.join(root, 'archive')
  put(env.FORGE_AGY_ARCHIVE, 'conversations', 'other.db')
  assert.equal(detect().agy, false)
  put(env.FORGE_AGY_ARCHIVE, 'conversations', id + '.db')
  assert.equal(detect().agy, true)
})

test('Windows 仅安装程序、尚无会话时仍显示对应归档', t => {
  const {env, home, detect, put} = fixture(t)
  put(env.LOCALAPPDATA, 'omp', 'omp.exe')
  put(env.LOCALAPPDATA, 'Programs', 'Antigravity', 'Antigravity.exe')
  put(env.LOCALAPPDATA, 'hermes', 'bin', 'hermes.cmd')
  assert.deepEqual(detect(), all)
  assert.equal(detectArchiveSources({env, home})['omp-legacy'], false)
})

test('仅匹配注入的 Path 或 PATH 中的独立命令，忽略同名前缀和目录', t => {
  const {root, env, detect, put} = fixture(t)
  const bin = path.join(root, 'custom bin')
  put(bin, 'fomp.cmd')
  put(bin, 'hermes.exe.old')
  fs.mkdirSync(path.join(bin, 'agy.exe'))
  env.Path = ['', 'relative', `"${bin}"`].join(path.delimiter)
  assert.deepEqual(detect(), none)
  put(bin, 'omp.cmd')
  put(bin, 'hermes.exe')
  put(bin, 'agy.cmd')
  assert.deepEqual(detect(), all)
  env.PATH = env.Path
  delete env.Path
  assert.deepEqual(detect(), all)
})
