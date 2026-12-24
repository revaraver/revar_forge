import { setTimeout as delay } from 'node:timers/promises'
import { scope } from './comfy.mjs'
import { randomUUID } from 'node:crypto'
import { openAsBlob } from 'node:fs'
import { realpath, stat } from 'node:fs/promises'
import { extname, isAbsolute, relative, sep } from 'node:path'

export async function upload(port, { path }) {
  if (!isAbsolute(path)) throw Error('请使用插件工作或媒体目录下文件的绝对路径')
  const file=await realpath(path), ext=extname(file).toLowerCase()
  let allowed=false
  for (const root of ['FORGE_PLUGIN_WORK_DIR','FORGE_IMAGE_DIR','FORGE_AUDIO_DIR'].map(k=>process.env[k]).filter(Boolean)) {
    if (!isAbsolute(root)) continue
    const dir=await realpath(root).catch(()=>null)
    if (!dir) continue
    const r=relative(dir,file)
    if (!isAbsolute(r) && !r.startsWith('..'+sep) && r!=='..') allowed=true
  }
  if (!allowed || !/^\.(png|jpe?g|webp|wav|mp3|flac|ogg|m4a)$/.test(ext)) throw Error('只允许工作或媒体目录中的图像或音频')
  const info=await stat(file)
  if (!info.isFile() || !info.size || info.size>100*1024*1024) throw Error('输入文件无效或超过 100 MB')
  const form=new FormData(), name='forge_'+scope.slice(0,16)+'_'+randomUUID()+ext
  form.set('image',await openAsBlob(file),name)
  const res=await fetch('http://127.0.0.1:'+port+'/upload/image',{method:'POST',redirect:'error',body:form,signal:AbortSignal.timeout(30000)})
  if (!res.ok) throw Error('ComfyUI 导入失败 HTTP '+res.status)
  const result=await res.json()
  if (result.name!==name || result.subfolder) throw Error('ComfyUI 输入目录不匹配')
  return { input:name }
}
export function executionError(job) {
  const e=job.status?.messages?.find(m=>m[0]==='execution_error')?.[1]
  return e && { node_id:e.node_id,node_type:e.node_type,type:e.exception_type,message:String(e.exception_message||'').slice(0,1200) }
}
export async function waitFor(port, collect, { prompt_id, timeout_seconds=15, save=false }) {
  const deadline=Date.now()+timeout_seconds*1000
  let progress, socket
  try {
    while (true) {
      const result=await collect({prompt_id,save})
      if (!['pending','running'].includes(result.status) || Date.now()>=deadline) return {...result,prompt_id,progress}
      if (result.status==='running' && !socket && globalThis.WebSocket) {
        socket=new WebSocket('ws://127.0.0.1:'+port+'/ws')
        socket.addEventListener('error',()=>{})
        socket.addEventListener('message',e=>{
          if (typeof e.data!=='string') return
          try {
            const {type,data}=JSON.parse(e.data)
            if (type==='progress' && data.prompt_id===prompt_id && Number.isFinite(data.value) && Number.isFinite(data.max)) {
              progress={node:data.node,step:data.value,max:data.max}
            }
          } catch {}
        })
      }
      await delay(Math.min(1500,Math.max(0,deadline-Date.now())))
    }
  } finally { socket?.close() }
}
