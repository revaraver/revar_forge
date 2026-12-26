'use strict'
const path = require('node:path')
const {root,verify,lock} = require('./prepare.cjs')
const primary = require('./primary-lock.json')
const register = require('../../backend/command-registration.cjs')

async function main() {
  const pkg = path.join(root,'revar_forge')
  verify(path.join(pkg,'runtime/omp',lock.executable),primary.releaseSha256)
  verify(path.join(pkg,'runtime/node/node.exe'),lock.nodeSha256)
  const result = await register({root:pkg,action:'register'})
  if (!result.registered) throw Error('请在分发版设置的「常规」中检查命令注册状态')
  console.log('rf / fomp',result.target)
  if (result.warning) console.warn(result.warning)
}
main().catch(error=>{console.error(error.message);process.exitCode=1})
