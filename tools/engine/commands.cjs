'use strict'
const fs = require('node:fs')
const path = require('node:path')
const {spawnSync} = require('node:child_process')
const {root,verify,lock} = require('./prepare.cjs')
const pkg = path.join(root,'.forge-runtime-standalone')
const bin = path.join(process.env.USERPROFILE,'.local','bin')
if (!process.env.PATH.split(';').some(p=>p && !path.relative(bin,p))) throw Error('用户 .local/bin 不在 PATH 中')
const primary=require('./primary-lock.json')
const installed=JSON.parse(fs.readFileSync(path.join(pkg,'runtime','lock.json'),'utf8'))
verify(path.join(pkg,'runtime','omp',lock.executable),installed.sha256===primary.releaseSha256?primary.releaseSha256:primary.sha256)
verify(path.join(pkg,'runtime','node','node.exe'),lock.nodeSha256)
fs.accessSync(path.join(pkg,'fomp.cjs'))
const pending=[]
for (const name of ['rf','fomp']) {
  const file=path.join(bin,name+'.cmd')
  const script=`@echo off\r\nsetlocal\r\n"${pkg}\\runtime\\node\\node.exe" "${pkg}\\fomp.cjs" %*\r\nexit /b %errorlevel%\r\n`
  const search=spawnSync('where.exe',[name],{windowsHide:true,encoding:'utf8',cwd:root})
  if (search.status!==1 && (search.status!==0 || search.stdout.trim().split(/\r?\n/).some(p=>path.relative(file,p)))) throw Error('不能占用命令 '+name)
  if (fs.existsSync(file)) {
    if (fs.readFileSync(file,'utf8')!==script) throw Error('拒绝替换 '+file)
  } else pending.push({file,script})
}
for(const {file,script} of pending)fs.writeFileSync(file,script,{flag:'wx'})
console.log('rf / fomp',bin)
