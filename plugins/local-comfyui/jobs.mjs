import { setTimeout as delay } from 'node:timers/promises'
import { scope } from './comfy.mjs'
import { randomUUID } from 'node:crypto'
import { openAsBlob } from 'node:fs'
import { realpath, stat } from 'node:fs/promises'
import { extname, isAbsolute, relative, sep } from 'node:path'

export function inputFile(name) {
  if (!name || /[:\x00-\x1f]/.test(name) || name.split(/[\\/]/).some(s => !s || s === '.' || s === '..')) throw Error('请提供 ComfyUI input 相对文件名')
  const file = name.replaceAll('\\','/')
  const base = file.slice(file.lastIndexOf('/')+1)
  if (/^forge_[0-9a-f]{16}_/i.test(base) && !base.startsWith('forge_'+scope.slice(0,16)+'_')) throw Error('不能使用其他会话导入的素材')
  return file
}

export async function checkedMediaFile(file, formats, video) {
  if (!formats.test(extname(file).toLowerCase())) throw Error('输入文件格式不匹配')
  const info=await stat(file)
  if (!info.isFile() || !info.size || (!video && info.size>100*1024*1024)) throw Error('输入文件无效或超过 100 MB')
  return file
}

export async function mediaInput(path, formats, video=false) {
  if (!isAbsolute(path) || /^[\\/]{2}/.test(path)) throw Error('请使用插件工作或媒体目录下文件的本机绝对路径')
  const file=await realpath(path)
  const keys=['FORGE_PLUGIN_WORK_DIR','FORGE_IMAGE_DIR','FORGE_AUDIO_DIR']
  if (video) keys.push('FORGE_VIDEO_DIR')
  for (const root of keys.map(k=>process.env[k]).filter(Boolean)) {
    if (!isAbsolute(root)) continue
    const dir=await realpath(root).catch(()=>null)
    if (!dir) continue
    const r=relative(dir,file)
    if (!isAbsolute(r) && !r.startsWith('..'+sep) && r!=='..') return checkedMediaFile(file,formats,video)
  }
  throw Error('只允许工作或媒体目录中的文件')
}

export async function upload(port, { path }) {
  const file=await mediaInput(path,/^\.(png|jpe?g|webp|wav|mp3|flac|ogg|m4a)$/)
  const ext=extname(file).toLowerCase()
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
      if (!['pending','running'].includes(result.status) || Date.now()>=deadline) return {...result,prompt_id,progress:result.progress ?? progress}
      if (result.status==='running' && !result.native && !socket && globalThis.WebSocket) {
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
