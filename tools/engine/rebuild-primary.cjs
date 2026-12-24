'use strict'
// Reproduce the pinned source inputs. A new Bun bytecode build can have a
// different digest. Never promote it into an installed runtime automatically.
const fs=require('node:fs'),path=require('node:path')
const {createHash}=require('node:crypto')
const {execFileSync}=require('node:child_process')
const {root,cache,verify,lock}=require('./prepare.cjs')
const primary=require('./primary-lock.json')
const repo=path.join(root,'.forge-runtime-source','oh-my-pi')
const home=path.join(root,'.forge-runtime-source','build-home')
const patch=path.join(__dirname,'forge-sql.patch')
const addon=path.join(repo,'packages/natives/native/pi_natives.win32-x64.node')
const built=path.join(repo,'packages/coding-agent/dist/omp.exe')
const options={cwd:repo,windowsHide:true}
const git=(...args)=>execFileSync('git',args,options)
const digest=bytes=>createHash('sha256').update(bytes).digest('hex')
const mode=process.argv[2]??'--check'
if(!['--check','--build','--release'].includes(mode)||process.argv.length>3)throw Error('使用 --check 核对构建输入，--build 生成开发候选，--release 生成发行候选')
if(process.platform!=='win32'||process.arch!=='x64'||primary.revision!==lock.revision||primary.upstreamSha256!==lock.sha256)throw Error('请检查固定的 Windows x64 引擎版本')
verify(patch,primary.patchSha256)
verify(path.join(cache,'omp.exe'),lock.sha256)
if(git('rev-parse','HEAD').toString().trim()!==lock.revision)throw Error('内置源码未处于固定提交')
const diff=()=>git('diff','--no-ext-diff','--no-color','HEAD','--')
if(mode!=='--check'&&!diff().length)git('apply',patch)
if(digest(diff())!==primary.patchSha256)throw Error('请核对工作树和 Forge 补丁，不自动覆盖其他引擎改动')
const nativeCache=path.join(cache,path.basename(addon))
if(mode!=='--check'&&!fs.existsSync(addon)) {
  verify(nativeCache,primary.nativeSha256)
  fs.copyFileSync(nativeCache,addon,fs.constants.COPYFILE_EXCL)
}
verify(addon,primary.nativeSha256)
const env={...process.env,HOME:home,USERPROFILE:home}
for(const key of Object.keys(env))if(/^(?:PI_|OMP_|ORBIT_|FORGE_|CROSS_TARGET$|BUN_COMPILE_EXECUTABLE_PATH$)/i.test(key))delete env[key]
const bun=(args,stdio='inherit')=>execFileSync('bun',args,{...options,env,stdio,encoding:'utf8'})
if(bun(['--version'],'pipe').trim()!==primary.bunVersion)throw Error('需要 Bun '+primary.bunVersion)
if(mode==='--check') {
  for(const dir of ['', 'release']) {
    const file=path.join(cache,dir,'fomp.exe')
    if(dir || fs.existsSync(file))verify(file,dir?primary.releaseSha256:primary.sha256)
  }
  console.log('已校验引擎版本、补丁、原生模块、Bun 及新旧引擎')
} else {
  fs.mkdirSync(home,{recursive:true})
  bun(['install','--ignore-scripts','--frozen-lockfile'])
  const release=mode==='--release'
  let candidate=built
  if(release){
    candidate=path.join(fs.mkdtempSync(path.join(cache,'candidate-')),'fomp.exe')
    env.FORGE_ENGINE_CANDIDATE=candidate
    bun(['--cwd=packages/coding-agent','--preload',path.join(__dirname,'release-engine.mjs'),'scripts/build-binary.ts'])
  }else bun(['--cwd=packages/coding-agent','run','build'])
  const sha=digest(fs.readFileSync(candidate))
  console.log('候选引擎',candidate,sha)
  if(sha!==(release?primary.releaseSha256:primary.sha256))console.log('候选引擎与已验证构建的哈希不同，请隔离验证后再更新构建锁和缓存。')
}
