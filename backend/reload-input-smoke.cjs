'use strict'
// Default to document focus emulation. Only --native-focus tests OS activation.
const fs=require('node:fs'),os=require('node:os'),path=require('node:path'),assert=require('node:assert/strict')
const {spawn}=require('node:child_process'),{randomUUID}=require('node:crypto'),{once}=require('node:events')
const {setTimeout:delay}=require('node:timers/promises')
async function launch(){
  const {profile}=require('./fuse-smoke.cjs')
  const original=process.cwd(),base=fs.mkdtempSync(path.join(os.tmpdir(),'forge-input-'))
  const cwd=path.join(base,'project'),dir=path.join(base,'data'),id=randomUUID()
  profile(base,cwd,dir,1)
  try{
    fs.writeFileSync(path.join(dir,'desktop-options.json'),JSON.stringify({tray:false,acceleration:false,bell:'off'}))
    const bucket=path.join(base,'.omp','agent','sessions','-project'),timestamp=new Date().toISOString()
    fs.mkdirSync(bucket,{recursive:true})
    const rows=[{type:'session',version:3,id,cwd,timestamp,title:'Reload input fixture'}]
    for(let i=1;i<=3561;i++)rows.push({id:i.toString(16).padStart(8,'0'),parentId:i===1?null:rows[i-1].id,timestamp,type:'message',message:{role:'user',attribution:'user',content:'Offline test '+i,timestamp:Date.now()}})
    fs.writeFileSync(path.join(bucket,timestamp.replace(/[.:]/g,'-')+'_'+id+'.jsonl'),rows.map(r=>JSON.stringify(r)).join('\n')+'\n')
    const args=process.argv.includes('--native-focus')?[__filename,'--native-focus']:[__filename]
    const child=spawn(require('electron'),args,{stdio:'inherit',windowsHide:true,env:{...process.env,FORGE_INPUT_FIXTURE:id}})
    const [code]=await once(child,'exit');assert.equal(code,0)
  }finally{
    process.chdir(original)
    await fs.promises.rm(base,{recursive:true,force:true,maxRetries:8,retryDelay:180})
  }
}
async function run(win){
  const wc=win.webContents,js=s=>wc.executeJavaScript(s)
  const until=async s=>{
    const start=Date.now()
    while(!await js(`!!(${s})`)){
      if(Date.now()-start>12000)throw Error('Not ready: '+s)
      await delay(50)
    }
  }
  const click=async selector=>{
    await until(selector)
    const pos=await js(`(async()=>{
      const el=${selector};el.scrollIntoView({block:'nearest'})
      await new Promise(r=>requestAnimationFrame(()=>requestAnimationFrame(r)))
      const b=el.getBoundingClientRect(),x=Math.floor(b.x+b.width/2),y=Math.floor(b.y+b.height/2)
      return {x,y,hit:el.contains(document.elementFromPoint(x,y))}
    })()`)
    assert(pos.hit,'click intercepted: '+selector)
    const {x,y}=pos
    for(const type of ['mouseDown','mouseUp'])wc.sendInputEvent({type,x,y,button:'left',clickCount:1})
  }
  const field=`document.querySelector('.oc-compose textarea:not([readonly])')`
  const button=name=>`[...document.querySelectorAll('button')].find(b=>b.textContent.trim()==='${name}'||b.getAttribute('aria-label')==='${name}')`
  const type=async keyCode=>{
    for(const type of ['keyDown','char','keyUp'])wc.sendInputEvent({type,keyCode})
    await delay(80)
  }
  const check=async stage=>{
    const state=await js(`({focused:document.hasFocus(),active:document.activeElement.tagName,editable:!!${field},text:${field}?.value})`)
    console.log(stage,JSON.stringify({win:win.isFocused(),web:wc.isFocused(),enabled:win.isEnabled(),...state}))
    return state
  }
  assert.equal(await js("window.forge.call('info').then(i=>i.dataDir)"),process.env.FORGE_DATA)
  await js(`localStorage.setItem('forge.last',JSON.stringify('${process.env.FORGE_INPUT_FIXTURE}'))`)
  const native=process.argv.includes('--native-focus')
  if(!native){
    wc.debugger.attach()
    await wc.debugger.sendCommand('Emulation.setFocusEmulationEnabled',{enabled:true})
  }
  const loaded=once(wc,'did-finish-load');wc.reload();await loaded;await until(field)
  if(native)win.focus()
  await delay(200)
  await click(field);await type('a')
  const before=await check('before');assert(before.focused&&before.text==='a')
  await click(button('工作台设置'));await click(button('运行状态'))
  await until(button('重启会话'))
  const done=once(wc,'did-finish-load')
  await click(button('重新加载窗口'))
  await click(button('确认重载'))
  await done;await until(field)
  const mounted=await check('mounted');assert(mounted.focused&&mounted.active==='TEXTAREA'&&mounted.text==='a')
  await click(field);await type('b');const state=await check('after click')
  assert(state.focused&&state.active==='TEXTAREA'&&state.text.length===2&&state.text.includes('a')&&state.text.includes('b'))
  await wc.insertText('中文');await until(`${field}.value.includes('中文')`)
  console.log('Reload input OK',native?'(native focus)':'(hidden, emulated document focus)')
}
function electron(){
  const {app}=require('electron')
  assert(process.env.FORGE_INPUT_FIXTURE&&path.basename(process.env.USERPROFILE).startsWith('forge-input-')&&process.env.FORGE_DATA===path.join(process.env.USERPROFILE,'data'))
  console.log('Fixture PID',process.pid)
  app.once('browser-window-created',(_,win)=>win.webContents.once('did-finish-load',async()=>{
    const timer=setTimeout(()=>{console.error('Reload test timed out');require('./client.cjs')(()=>{})('shutdown').finally(()=>app.exit(1))},30000)
    let code=0
    try{await run(win)}catch(e){console.error(e);code=1}
    finally{
      const call=require('./client.cjs')(()=>{})
      await call('shutdown').catch(console.error);clearTimeout(timer);app.exit(code)
    }
  }))
  if(process.argv.includes('--native-focus'))require('../desktop.cjs')
  else require('./smoke-desktop.cjs')
}
if(process.versions.electron)electron()
else launch().catch(e=>{console.error(e);process.exitCode=1})
