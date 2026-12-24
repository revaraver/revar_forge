import { createReplyTracker } from './reply-completion.mjs'

export const tones = { tone:'清音', drop:'水滴', rise:'双音上行', fall:'双音下行', system:'Windows 铃声' }
export const soundEvents = {
  reply:'普通对话与一级 · 回复完成', request:'普通对话与一级 · 等待操作',
  report:'二级指挥官 · 报告完成', approval:'二级指挥官 · 等待操作',
}
export function soundOptions({ sounds, bell }, oldVolume = 45) {
  const enabled = bell !== 'off'
  const defaults = {
    reply:{enabled, tone:bell === 'system' ? 'system' : 'tone', volume:oldVolume},
    request:{enabled, tone:'rise', volume:45},
    report:{enabled, tone:'drop', volume:24},
    approval:{enabled, tone:'fall', volume:40},
  }
  return Object.fromEntries(Object.entries(defaults).map(([key,value]) => [key, validSound(sounds?.[key]) ? sounds[key] : value]))
}
export function validSound(sound) {
  return typeof sound?.enabled === 'boolean' && typeof sound.tone === 'string' && Object.hasOwn(tones,sound.tone) &&
    Number.isInteger(sound.volume) && sound.volume >= 0 && sound.volume <= 100
}
export function validSounds(value) {
  return value && Object.keys(value).length === Object.keys(soundEvents).length && Object.keys(soundEvents).every(key=>validSound(value[key]))
}

// Only the desktop plays sounds, even with multiple windows. Snapshotting or
// reattaching to an existing dialog never generates another request cue.
export function createSoundTracker() {
  const tracker = createReplyTracker(), pending = new Map(), captains = new Set()
  function remember(worker) {
    if (worker.fuseRootSid) captains.add(worker.id)
    if (worker.pending?.length) pending.set(worker.id,new Set(worker.pending))
    else pending.delete(worker.id)
  }
  return {
    snapshot(workers) { tracker.snapshot(workers); workers.forEach(remember) },
    observe(event) {
      const completed = tracker.observe(event)?.completed
      const {id} = event
      if (event.type === 'disconnect') { pending.clear(); captains.clear(); return }
      if (!id) return
      if (event.type === 'worker' && event.closed) { pending.delete(id); captains.delete(id); return }
      if (event.fuseQuiet) {
        if (event.type==='worker') remember(event)
        return
      }
      if (event.fuseRootSid) captains.add(id)
      const captain = captains.has(id)
      if (event.type === 'worker') {
        const old = pending.get(id)
        remember(event)
        if (event.pending?.some(key=>!old?.has(key))) return captain ? 'approval' : 'request'
      }
      if (completed) return captain ? 'report' : 'reply'
    }
  }
}
