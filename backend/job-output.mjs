import { createHash } from 'node:crypto'

// A snapshot is independent of wait's cursors. Only scan the selected job, and
// skip reading retained lines entirely when its watermarks haven't moved.
const limit = 128 * 1024
function tail(text, max) {
  return text.length > max ? {text:text.slice(-max),truncated:true} : {text}
}

async function streamTail(job, info, max) {
  const {id, label} = info
  if (info.binary) return {id,label,text:'',binary:true}
  if (!info.bytes) return {id,label,text:''}
  // readLines withholds the current line until LF or exit. The engine only
  // exposes raw streams for commands that don't require secret redaction.
  if (info.partial && job.process?.streams) {
    const chunk = job.process.streams.read(id, Math.max(0, info.bytes - max))
    if (chunk) {
      const raw = Bun.stripANSI(chunk.data.toString('utf8')).replaceAll('\r\n','\n')
      const text = raw.includes('\r') ? raw.split('\n').map(line=>line.slice(line.lastIndexOf('\r')+1)).join('\n') : raw
      return {id,label,text,truncated:chunk.start > 0}
    }
  }
  const page = await job.outputs.readLines(id,{from:1,max:1500,newest:true})
  if (!page) return {id,label,text:'',truncated:true}
  const result = tail(page.lines.join('\n'),max)
  if (page.from > 1 || page.clipped.length) result.truncated = true
  return {id,label,...result,binary:page.binary}
}

export async function jobOutput(ctx, {jobId,revision}) {
  const {AsyncJobManager} = await import('@oh-my-pi/pi-coding-agent/async/job-manager')
  const manager = AsyncJobManager.instance()
  const job = manager?.getJob(jobId)
  if (!job || job.foreground || job.ownerId !== ctx.agent.id) return null
  const status = job.status
  const streams = await job.outputs?.list() ?? []
  if (manager.getJob(jobId) !== job || job.ownerId !== ctx.agent.id) return null
  const running = status === 'running'
  const result = job.resultText ?? job.errorText
  const progress = running ? job.progressText : result ?? job.progressText
  const primary = streams.find(s=>s.id === 0)
  const reported = job.latestDetails?.exitCode
  const code = job.origin === 'shellChild' && !running && /^exit (\d+)\b/.exec(result)?.[1]
  const exitCode = typeof reported === 'number' ? reported : code ? Number(code) :
    job.type === 'bash' && status === 'completed' ? 0 : undefined
  const version = createHash('sha256').update(JSON.stringify([jobId,job.generation,status,exitCode,streams]))
  if (!primary || primary.partial) version.update(progress ?? '')
  const current = version.digest('base64url')
  if (current === revision) return {unchanged:true}
  const value = {jobId,native:true,title:job.intent || job.label || jobId,status,command:job.process?.command,
    exitCode,revision:current,text:''}
  if (primary) {
    const output = await streamTail(job,primary,limit)
    value.text = output.binary ? '二进制输出，未显示' : output.text
    value.truncated = output.truncated
    if (running && primary.partial && !job.process?.streams && progress) Object.assign(value,tail(progress,limit))
  } else if (job.origin === 'shellChild') {
    if (job.resultTail?.streamId === 0) Object.assign(value,tail(job.resultTail.lines.join('\n'),limit),{truncated:job.resultTail.from>1})
    else if (!streams.length) value.unavailable = '引擎未保留此任务的输出流'
  } else if (progress != null) Object.assign(value,tail(progress,limit))
  else if (!streams.length) value.unavailable = '此任务没有可读取的输出流'
  const extra = streams.filter(s=>s.id !== 0)
  if (extra.length) {
    const max = Math.floor(limit / extra.length)
    value.streams = []
    for (const stream of extra) value.streams.push(await streamTail(job,stream,max))
  }
  return value
}
