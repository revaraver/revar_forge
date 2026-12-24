'use strict'
const childProcess=require('node:child_process')
const {_electron}=require('playwright-core')

// Playwright starts Electron via a command shell on Windows and does not expose
// windowsHide on electron.launch. Limit this change to the fixture launch itself.
module.exports=async function launchDesktop({env={...process.env},timeout=20000,entry=require.resolve('./smoke-desktop.cjs')}={}){
  const spawn=childProcess.spawn
  if(process.platform==='win32')childProcess.spawn=function(file,args,options){
    if(options?.shell&&options.env?.FORGE_DATA===env.FORGE_DATA)options={...options,windowsHide:true}
    return spawn(file,args,options)
  }
  try{
    return await _electron.launch({executablePath:require('electron'),args:[entry],env,timeout})
  }finally{childProcess.spawn=spawn}
}
