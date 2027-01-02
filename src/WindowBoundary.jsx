import React,{useState} from 'react'
import {createRoot} from 'react-dom/client'
import {initUiFont} from './uiFont.js'

// Only accept locations in this build's entry point or a loaded Vite chunk.
// A rejection can contain arbitrary text or even a throwing stack getter.
function bundleFrames(error,event){
  const frames=[]
  const assets=new URL('./assets/',document.baseURI).href
  function add(location){
    const match=/^([\w.-]{1,64}-[\w-]{8}\.js):\d{1,8}:\d{1,8}$/.exec(location)
    if(!match)return
    const url=assets+match[1]
    if(url===import.meta.url||performance.getEntriesByName(url,'resource').length)frames.push(location)
  }
  try{
    const stack=error?.stack
    if(typeof stack==='string'){
      for(const line of stack.slice(0,16384).split('\n',32)){
        if(!line.startsWith('    at '))continue
        const start=line.lastIndexOf(assets)
        if(start<0||![' ','('].includes(line[start-1]))continue
        add(line.slice(start+assets.length,line.endsWith(')')?-1:undefined))
        if(frames.length===6)break
      }
    }
  }catch{ /* A missing stack must not prevent reporting a failed root. */ }
  if(!frames.length&&event?.filename?.startsWith(assets))add(`${event.filename.slice(assets.length)}:${event.lineno}:${event.colno}`)
  return frames
}

const nextReport=new Map()
let reporting=false
function reportFault(kind,error,event){
  const now=performance.now()
  if(reporting||now<nextReport.get(kind))return
  nextReport.set(kind,now+10000)
  reporting=true
  try{
    const frames=bundleFrames(error,event)
    window.forge.call('rendererFault',{kind,frames}).catch(()=>{})
  }catch{ /* The bridge may already be shutting down. */ }
  finally{reporting=false}
}

function WindowFallback(){
  const [retry,setRetry]=useState(false)
  async function reload(){
    try{await window.forge.call('desktopAction',{action:'reload'})}
    catch{setRetry(true)}
  }
  return <section className="welcome" data-forge-window-fault="react"><div>
    <h1>当前窗口显示异常</h1>
    <p>后台任务和终端仍在运行。可以只重新加载这个窗口。</p>
    <div className="welcome-actions"><button className="primary" onClick={reload}>重新加载当前窗口</button></div>
    {retry&&<p role="status">暂时无法重新加载，请稍后重试。</p>}
  </div></section>
}

class WindowBoundary extends React.Component{
  state={failed:false}
  static getDerivedStateFromError(){return {failed:true}}
  render(){return this.state.failed?<WindowFallback/>:this.props.children}
}

export function mountWindow(children){
  window.addEventListener('error',event=>reportFault('error',event.error,event))
  window.addEventListener('unhandledrejection',event=>reportFault('rejection',event.reason))
  try{initUiFont()}catch(error){reportFault('error',error)}
  const root=createRoot(document.getElementById('root'),{
    onCaughtError(error,{errorBoundary}){
      if(errorBoundary instanceof WindowBoundary)reportFault('react',error)
    }
  })
  root.render(<WindowBoundary>{children}</WindowBoundary>)
}
