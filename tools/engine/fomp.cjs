'use strict'
const {spawn}=require('node:child_process')
const {once}=require('node:events')
const {ompPath,primary,agent}=require('./backend/locations.cjs')
const path=require('node:path')
const args=process.argv.slice(2)
async function main(){
  if(['update','upgrade','self-update'].includes(args[0]))throw Error('此版本由 revar_forge 管理，请通过独立版构建流程更新引擎。')
  const simple=['--version','-v','--help','-h','config','models','version','help'].includes(args[0])||args.includes('--no-session')
  const call=primary&&!simple&&require('./backend/client.cjs')(()=>{})
  if(call){
    let ids=null
    for(let i=0;i<args.length&&args[i]!=='--';i++) {
      const [flag,inline]=args[i].split('=',2)
      if(!['--resume','--session','-r','--restore','--session-id','--fork','--session-dir'].includes(flag))continue
      const value=inline??args[i+1]
      if(!value||value.startsWith('-'))continue
      const relative=path.relative(path.join(agent,'sessions'),path.resolve(value))
      if(!path.isAbsolute(relative)&&relative!=='..'&&!relative.startsWith('..'+path.sep))throw Error('旧版会话已冻结，请用 UUID 续聊。')
      if(flag!=='--session-dir'&&/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/.test(value))ids=[value]
    }
    try{await call('nativeHistoryOpen',{ids})}catch(error){
      if(/未知操作.*nativeHistoryOpen/.test(error.message))throw Error('旧版后台仍在运行，请在任务结束后完整重启独立版。')
      throw error
    }
  }
  try {
    // Keep draining daemon broadcasts while the terminal owns the working copy.
    const child=spawn(ompPath,args,{stdio:'inherit',windowsHide:false,env:require('./backend/engine.cjs').engineEnv()})
    const [code]=await once(child,'close')
    return code??1
  } finally {
    if(call){const state=await call('nativeHistoryClose');if(state.error)throw Error(state.error)}
  }
}
main().then(code=>process.exit(code),error=>{console.error(error.message);process.exit(1)})
