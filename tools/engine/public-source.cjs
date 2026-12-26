'use strict'
const fs = require('node:fs')
const path = require('node:path')
const { execFileSync } = require('node:child_process')
const root = path.resolve(__dirname, '../..')

// Git handles normal discovery and .gitignore. Check the index as well, since
// ignoring a file cannot remove an earlier tracked copy or a forced addition.
function allowed(name) {
  if (/^tools\/engine\/(?:forge\.agent\.mjs|magpie-plugins\.cjs|settings\.json)$/i.test(name)) return false
  return !name.split('/').some(part => !part || /[\\:\x00-\x1f]|^\.{1,2}$|^(?:plugins|plugin-data|node_modules|win-runtime|dist-v2|revar_forge(?:-data)?|backups|\.worktrees|\.env(?:\..*)?|\.git|\.omp)$|^(?:\.forge-runtime-|\.revar-forge-update-|revar_forge\.previous-)|\.(?:private|local|bak|tmp)(?:\.|$)|\.(?:sqlite3?|db)(?:-.*)?$|\.(?:log|jsonl|key|pem|pfx|p12|pkcs8|dpapi)$/i.test(part))
}
function git(dir, ...args) {
  return execFileSync('git', args, {cwd:dir,encoding:'utf8',windowsHide:true,maxBuffer:8*1024*1024})
}
function verify(dir, prepare = false) {
  const rows = git(dir,'ls-files','--stage','-z').split('\0').filter(Boolean)
  const unsafe = [], files = new Set()
  for (const row of rows) {
    const name = row.slice(row.indexOf('\t') + 1)
    if (!/^100(?:644|755) \w+ 0\t/.test(row) || !allowed(name)) unsafe.push(name)
    files.add(name)
  }
  if (prepare) {
    for (const name of git(dir,'ls-files','--others','--exclude-standard','-z').split('\0').filter(Boolean)) {
      if (!allowed(name) || !fs.lstatSync(path.join(dir,name)).isFile()) unsafe.push(name)
      files.add(name)
    }
    for (const name of files) {
      const stat = fs.lstatSync(path.join(dir,name),{throwIfNoEntry:false})
      if (!stat) files.delete(name)
      else if (!stat.isFile()) unsafe.push(name)
    }
  }
  if (!files.size || unsafe.length) throw Error('源码包含本机文件、插件或链接\n' + unsafe.join('\n'))
  console.log(`公开源码检查通过，共 ${files.size} 个文件`)
  return files
}
if (require.main === module) {
  const mode = process.argv[2]
  if (mode === 'prepare') {
    verify(root,true)
    console.log(git(root,'status','--short','--untracked-files=all'))
    console.log('已从当前源码目录识别变更。提交后推送 nightly 即可自动构建，无需复制到其他目录。')
  } else if (mode === 'check') verify(root)
  else throw Error('需要指定 prepare 或 check')
}
module.exports = { allowed, verify }
