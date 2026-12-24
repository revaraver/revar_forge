'use strict'
const fs = require('node:fs')
const path = require('node:path')
const { execFileSync } = require('node:child_process')
const {verify} = require('../../backend/engine.cjs')
const lock = require('./lock.json')
const root = path.resolve(__dirname, '../..')
const repo = path.join(root, '.forge-runtime-source', 'oh-my-pi')
const cache = path.join(root, '.forge-runtime-engine', lock.version)
const git = (...args) => execFileSync('git', args, { cwd:root, windowsHide:true, encoding:'utf8' }).trim()
function prepare() {
  if (process.platform !== 'win32' || process.arch !== 'x64') throw Error('仅支持 Windows x64')
  if (!fs.existsSync(repo)) {
    fs.mkdirSync(path.dirname(repo), {recursive:true})
    git('clone', '--single-branch', '--branch', 'v'+lock.version, '--origin', 'upstream', '-c', 'core.longpaths=true', '-c', 'core.autocrlf=false', lock.upstream, repo)
    git('-C', repo, 'remote', 'set-url', '--push', 'upstream', 'DISABLED')
  }
  for (const [ref, expected] of [['v'+lock.version+'^{commit}', lock.revision], [lock.revision+'^{tree}', lock.tree]]) {
    if (git('-C',repo,'rev-parse',ref) !== expected) throw Error('上游源码与版本锁不匹配')
  }
  // Keep an independent, local Git object store. Never push development commits to upstream.
  const bare = path.join(path.dirname(repo),'forge-engine.git'), branch = 'forge/'+lock.version
  if (!git('-C',repo,'branch','--list',branch)) git('-C',repo,'branch',branch,lock.revision)
  if (!fs.existsSync(bare)) {
    git('clone','--bare','--no-hardlinks',repo,bare)
    git('--git-dir='+bare,'remote','remove','origin')
    git('--git-dir='+bare,'symbolic-ref','HEAD','refs/heads/'+branch)
  }
  if (!git('-C',repo,'remote').split(/\s+/).includes('forge')) git('-C',repo,'remote','add','forge',bare)
  if (git('--git-dir='+bare,'rev-parse','v'+lock.version+'^{commit}') !== lock.revision) throw Error('源码备份不匹配')
  fs.mkdirSync(cache,{recursive:true})
  const target = path.join(cache,'omp.exe')
  if (!fs.existsSync(target)) {
    const temp = fs.mkdtempSync(path.join(cache,'stage-'))
    try {
      const stage = path.join(temp,'omp.exe')
      const local = process.env.FORGE_OMP || path.join(process.env.LOCALAPPDATA || '', 'omp', 'omp.exe')
      let matched=false
      if (path.isAbsolute(local) && fs.existsSync(local)) {
        try { verify(local,lock.sha256); matched=true } catch {}
      }
      if (matched) fs.copyFileSync(local,stage)
      else execFileSync('curl.exe',['-fLSs','--proto','=https','--max-time','300','-o', stage,`${lock.upstream.slice(0,-4)}/releases/download/v${lock.version}/${lock.artifact}`],{windowsHide:true})
      verify(stage,lock.sha256)
      fs.renameSync(stage,target)
    } finally { fs.rmSync(temp,{recursive:true,force:true}) }
  }
  verify(target,lock.sha256)
  fs.writeFileSync(path.join(cache,'LICENSE'),git('-C',repo,'show',lock.revision+':LICENSE')+'\n')
  console.log('OMP',lock.version,lock.revision, target)
}
module.exports={root,cache,verify,lock}
if(require.main===module) prepare()
