import { readFileSync, mkdirSync, writeFileSync, renameSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { guardApi, guardEnabled } from './local.mjs'
import { scope } from './comfy.mjs'

const manifest = new URL('./plugin.json',import.meta.url)
export const version = JSON.parse(readFileSync(manifest)).version
const data = process.env.FORGE_COMFY_DATA_DIR
const file = data && join(data,'workers',scope+'.json')
const port = process.env.FORGE_COMFY_PORT || '8188'
export function announce() {
  if (!file) return
  try {
    mkdirSync(join(data,'workers'),{recursive:true})
    const temp = file+'.'+process.pid
    writeFileSync(temp, JSON.stringify({pid:process.pid,version,guard:guardEnabled(port),port:Number(port)}))
    renameSync(temp,file)
    process.on('exit',()=>{
      try { if (JSON.parse(readFileSync(file)).pid === process.pid) rmSync(file) } catch {}
    })
  } catch (error) { console.error('无法登记 MCP 版本',error.message) }
}
export function runningVersion() {
  try {
    const worker=JSON.parse(readFileSync(file))
    if (!Number.isSafeInteger(worker.pid) || worker.pid<=0) return null
    process.kill(worker.pid,0)
    return worker
  } catch { return null }
}
let cached
export async function guardStatus() {
  if (cached && cached.until>Date.now()) return cached.value
  let value
  try {
    const info=await guardApi('/status',{timeout:1200})
    const holders=Array.isArray(info.holders)?info.holders:Object.keys(info.holders||{})
    value={online:true, forge_active:holders.includes('comfyui:forge'), passive_active:holders.includes('comfyui'),
      lease_active:info.lease_active,queue_busy:info.comfy_queue_busy}
  } catch { value={online:false} }
  cached={until:Date.now()+4000,value}
  return value
}
export async function status(get) {
  const guarded = guardEnabled(port)
  const [queue,stats,guard] = await Promise.all([
    get('/queue',{timeout:2500}).catch(e=>({error:e.message})),
    get('/system_stats',{timeout:2500}).catch(e=>({error:e.message})),
    guarded?guardStatus():null
  ])
  const disk=JSON.parse(readFileSync(manifest)).version
  return { mcp:{version,pid:process.pid,disk,reload_required:disk!==version},port:Number(port),online:Array.isArray(queue.queue_running),
    running:queue.queue_running?.length,pending:queue.queue_pending?.length,comfy_version:stats.system?.comfyui_version,
    devices:stats.devices?.map(({name,vram_total,vram_free})=>({name,vram_total,vram_free})),
    guard:{route:guarded?'guard':'direct',...guard},issues:[queue.error,stats.error].filter(Boolean) }
}
