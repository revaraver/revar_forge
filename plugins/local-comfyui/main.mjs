import { randomBytes } from 'node:crypto'
import { mkdir, mkdtemp, open, rm } from 'node:fs/promises'
import { join } from 'node:path'
import { pipeline } from 'node:stream/promises'
import { serve, tool } from './stdio.mjs'
import { localApi, mediaDir, submitPrompt } from './local.mjs'
import { recipeTools } from './recipes.mjs'
import { nodeCatalog, graphShape, validate, modelGroups } from './nodes.mjs'
import { announce, version, status as serviceStatus } from './runtime.mjs'
import { upload, executionError, waitFor } from './jobs.mjs'
import { record } from './records.mjs'
import { localTools } from './native-tools.mjs'
import { hasLocalNative, loadLocalNative } from './native-bridge.mjs'
import { scope, mine, outputs, view } from './comfy.mjs'

const port = process.env.FORGE_COMFY_PORT || '8188'
const get = localApi(port, 'ComfyUI')
const string = { type: 'string' }

let legacyNodes
async function nodeNames() {
  if (legacyNodes && Date.now() < legacyNodes.expires) return legacyNodes.names
  try {
    return await get('/forge/node_names')
  } catch (error) {
    if (error.status !== 404) throw error
  }
  // Older servers scan model folders here. Keep only names and periodically recheck support.
  const names = Object.keys(await get('/object_info', { timeout: 90000 }))
  legacyNodes = { names, expires: Date.now() + 300000 }
  return names
}

async function inspect({ node_filter }) {
  const { queue_running, queue_pending } = await get('/queue')
  const result = { running: queue_running.length, pending: queue_pending.length }
  if (typeof node_filter === 'string') {
    const nodes = await nodeNames()
    result.nodes = nodes.filter(n => n.toLowerCase().includes(node_filter.toLowerCase())).slice(0, 100)
  }
  return result
}

const catalog = nodeCatalog(get)
async function submit({ workflow }, engine) {
  graphShape(workflow)
  const { prompt_id, number } = await submitPrompt(port, { prompt: workflow, extra_data: { forge_session: scope, forge_workflow: engine } })
  if (!prompt_id) throw Error('服务未返回 prompt_id，请先核对队列，勿重复提交')
  record(prompt_id, 'pending', [], engine)
  return { prompt_id, number }
}

async function collect({ prompt_id, save = false }) {
  if (typeof prompt_id !== 'string' || !/^[a-zA-Z0-9_-]{1,128}$/.test(prompt_id) || typeof save !== 'boolean') throw Error('参数无效')
  if (hasLocalNative && /^native_[a-f0-9]{32}$/.test(prompt_id)) return (await loadLocalNative()).collectNative(prompt_id)
  const history = await get('/history/' + prompt_id)
  const job = Object.hasOwn(history, prompt_id) && history[prompt_id]
  if (!job) {
    const queue = await get('/queue')
    const match = row => mine(row) && row[1] === prompt_id
    return { status: queue.queue_running.some(match) ? 'running' : queue.queue_pending.some(match) ? 'pending' : 'unknown' }
  }
  if (!mine(job.prompt)) throw Error('无法导入其他会话的任务')
  const files = outputs(job)
  const status = job.status?.status_str || 'unknown'
  if (!save || status !== 'success') {
    record(prompt_id, status, [], job.prompt[3].forge_workflow)
    return { status, files, error:executionError(job) }
  }
  const folders = new Map()
  const images = []
  const now = new Date()
  const pad = n => String(n).padStart(2, '0')
  const day = [now.getFullYear(), pad(now.getMonth() + 1), pad(now.getDate())].join('-')
  const time = [now.getHours(), now.getMinutes(), now.getSeconds()].map(pad).join('-')
  const batch = [time, scope.slice(0, 16), randomBytes(5).toString('hex')].join('_')
  try {
    for (const [index, file] of files.entries()) {
      if (!folders.has(file.kind)) {
        const root = await mediaDir(file.kind)
        if (file.kind === 'image') {
          const dir = join(root, day)
          await mkdir(dir, { recursive: true })
          folders.set(file.kind, dir)
        } else folders.set(file.kind, await mkdtemp(join(root, 'comfy-')))
      }
      const image = file.kind === 'image'
      const name = image ? batch + '_' + pad(images.length + 1) : String(index + 1)
      file.path = join(folders.get(file.kind), name + file.ext)
      await get(view(file), { consume: async response => {
        const handle = await open(file.path, 'wx')
        if (image) images.push(file.path)
        const stream = handle.createWriteStream()
        await pipeline(response.body, stream)
        if (!stream.bytesWritten) throw Error('ComfyUI 返回了空文件')
      } })
    }
    record(prompt_id, status, files, job.prompt[3].forge_workflow)
    return { status, files }
  } catch (error) {
    // Day folders are shared by concurrent jobs and sessions.
    for (const path of images) await rm(path, { force: true })
    for (const [kind, dir] of folders) if (kind !== 'image') await rm(dir, { recursive: true, force: true })
    throw error
  }
}

const page = { offset:{type:'integer',minimum:0},limit:{type:'integer',minimum:1,maximum:200},refresh:{type:'boolean'} }
announce()
await serve('comfy', [
  ...localTools(),
  tool('comfy_status','查看本进程与磁盘插件版本、服务、队列、显存和守卫状态。',{},[],()=>serviceStatus(get)),
  tool('comfy_node_info','按准确节点名读取必填、可选输入和加载器选项。',{node:string,...page},['node'],catalog.detail),
  tool('comfy_list_models','从实际加载器发现本地权重，按文件名或架构过滤。',{group:{type:'string',enum:modelGroups},filter:string,...page},[],catalog.models),
  tool('comfy_validate','预检 API 工作流的节点、依赖、权重、输入和连线，不入队。',{workflow:{type:'object'}},['workflow'],({workflow})=>validate(workflow,catalog)),
  tool('comfy_upload_input','把经用户授权的插件工作或媒体目录内图片、音频导入 ComfyUI input，返回相对文件名。',{path:string},['path'],a=>upload(port,a)),
  ...recipeTools(catalog,submit),
  tool('comfy_wait','等待本会话任务，超时返回当前状态和可用的采样进度，不重提。',
    {prompt_id:string,timeout_seconds:{type:'integer',minimum:0,maximum:45},save:{type:'boolean'}},['prompt_id'],a=>waitFor(port,collect,a)),
  tool('comfy_inspect', '查看本机队列数量，可按名称筛选已安装的节点。', { node_filter: string }, [], inspect),
  tool('comfy_run_raw_workflow', '向本机队列提交一份已审核的 API 工作流。', { workflow: { type: 'object' } }, ['workflow'], submit),
  tool('comfy_collect', '查询本会话任务，save=true 时按媒体类型另存完成的产物。',
    { prompt_id: string, save: { type: 'boolean', default: false } }, ['prompt_id'], collect)
], version)
