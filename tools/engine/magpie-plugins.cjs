'use strict'
const fs = require('node:fs')
const path = require('node:path')
const { template } = require('./adapter.cjs')
const root = path.resolve(__dirname, '../..')
const source = path.join(root, 'plugins/magpie-plugins/plugins')

function dynamicAdapter() {
  const code = template()
  const start = code.indexOf("const dir = '__FORGE_AGENT_DIR__'")
  if (start < 0) throw Error('Forge adapter template changed')
  return `import profile from './profile.mjs'
if (!profile.dir) throw Error(profile.error || '尚未定位 Forge。请先启动 Forge，等待插件自动发现。')
` + code.slice(start).replace("'__FORGE_AGENT_DIR__'", 'profile.dir')
}

// The checkout can itself be registered with Magpie. Never package its profile.
function bundle(put) {
  const read = file => {
    if (!fs.lstatSync(file).isFile() || path.relative(path.resolve(fs.realpathSync.native(root), path.relative(root, file)), fs.realpathSync.native(file))) throw Error('插件模板必须是普通文件 ' + file)
    return fs.readFileSync(file)
  }
  for (const name of ['forge-adapter', 'magpie-model-compat']) {
    const src = path.join(source, name)
    const emit = (file, bytes) => put(name + '/' + file, bytes)
    emit('package.json', read(path.join(src, 'package.json')))
    emit('LICENSE', read(path.join(root, 'LICENSE')))
    emit('profile.mjs', 'export default {}\n')
    for (const file of ['picker.ps1', '选择 Forge 目录.cmd', 'locate.mjs', 'configure.mjs', 'rescan.mjs']) {
      emit(file, read(path.join(source, 'forge-adapter', file)))
    }
    emit('initialize.mjs', read(path.join(src, 'initialize.mjs')).toString().replace('../forge-adapter/configure.mjs', './configure.mjs'))
    if (name === 'forge-adapter') emit('forge.agent.mjs', dynamicAdapter())
    else emit('index.mjs', read(path.join(src, 'index.mjs')))
  }
}
function stage(target) {
  bundle((file, bytes) => {
    const dest = path.join(target, 'resources/magpie', file)
    fs.mkdirSync(path.dirname(dest), { recursive: true })
    fs.writeFileSync(dest, bytes, { flag: 'wx' })
  })
}
module.exports = { bundle, stage }
