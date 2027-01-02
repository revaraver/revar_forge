'use strict'
const { DatabaseSync } = require('node:sqlite')
const { randomUUID } = require('node:crypto')
const { join } = require('node:path')
const { existsSync } = require('node:fs')

function firstDue({ at, afterSeconds }, now) {
  if ((at == null) === (afterSeconds == null)) throw Error('at 和 afterSeconds 必须且只能提供一项')
  if (at == null) {
    if (!Number.isSafeInteger(afterSeconds) || afterSeconds < 1 || afterSeconds > 315360000) throw Error('afterSeconds 需要为正整数秒，最多十年')
    return now + afterSeconds * 1000
  }
  const parts = typeof at === 'string' && /^(\d{4})-(\d\d)-(\d\d)T([01]\d|2[0-3]):[0-5]\d(?::[0-5]\d(?:\.\d{1,3})?)?(?:Z|[+-](?:[01]\d|2[0-3]):[0-5]\d)?$/.exec(at)
  const due = Date.parse(at)
  if (!parts || !Number.isFinite(due) || new Date(Date.UTC(+parts[1],+parts[2]-1,+parts[3])).getUTCDate() !== +parts[3])
    throw Error('请用有效的 ISO 日期时间，如 2027-01-01T09:30:00，不带时区按本机时间')
  if (due <= now) throw Error('首次执行时间必须晚于当前时间')
  return due
}

function describe({ id, message, due, everySeconds, error, paused, runNow }, allPaused) {
  return { id, message, at: new Date(due).toISOString(), localTime: new Date(due).toLocaleString('zh-CN',{hour12:false}),
    ...(everySeconds && { everySeconds }), ...(error && { error }), ...((paused || allPaused) && { paused:true }),
    ...(runNow && { runNow:true }) }
}

function nonempty(value) {
  return typeof value === 'string' && value.trim().length > 0
}

function validate({ message, everySeconds }) {
  if (!nonempty(message) || message.length > 16000) throw Error('请提供完整的定时任务内容，最多 16000 字符')
  if (everySeconds != null && (!Number.isSafeInteger(everySeconds) || everySeconds < 60 || everySeconds > 315360000))
    throw Error('重复间隔 everySeconds 需要为整数秒，最短一分钟，最长十年')
}

function transaction(store, change) {
  store.exec('BEGIN IMMEDIATE')
  try {
    change()
    store.exec('COMMIT')
  } catch (error) {
    store.exec('ROLLBACK')
    throw error
  }
}

// Only the daemon owns timers. Keep an occurrence until the original session
// acknowledges its journal entry. Workers deduplicate retries by id + due.
module.exports = function schedules({ dataDir, deliver, isShuttingDown, notify }) {
  const file = join(dataDir,'schedules.sqlite')
  const pending = new Map()
  let db, closed = false, allPaused = false
  function changed() {
    try { notify?.() } catch (error) { console.warn('定时任务变更通知失败',error.message) }
  }
  function open() {
    if (db) return db
    const store = new DatabaseSync(file)
    try {
      transaction(store,()=>{
        store.exec(`CREATE TABLE IF NOT EXISTS schedules (
          id TEXT PRIMARY KEY, sid TEXT NOT NULL, origin TEXT NOT NULL, callId TEXT NOT NULL,
          message TEXT NOT NULL, due INTEGER NOT NULL, everySeconds INTEGER, error TEXT,
          UNIQUE(sid,origin,callId));
          CREATE TABLE IF NOT EXISTS schedule_state (id INTEGER PRIMARY KEY, paused INTEGER NOT NULL);
          INSERT OR IGNORE INTO schedule_state VALUES(1,0);
          CREATE TABLE IF NOT EXISTS schedule_history (
            seq INTEGER PRIMARY KEY, id TEXT NOT NULL, sid TEXT NOT NULL, message TEXT NOT NULL,
            due INTEGER NOT NULL, time INTEGER NOT NULL, status TEXT NOT NULL, error TEXT)`)
        if (!store.prepare("SELECT 1 FROM pragma_table_info('schedules') WHERE name='revision'").get()) {
          store.exec(`ALTER TABLE schedules ADD COLUMN paused INTEGER NOT NULL DEFAULT 0;
            ALTER TABLE schedules ADD COLUMN revision INTEGER NOT NULL DEFAULT 1;
            ALTER TABLE schedules ADD COLUMN runNow INTEGER NOT NULL DEFAULT 0;
            UPDATE schedules SET paused=1 WHERE error IS NOT NULL`)
        }
      })
      db = store
      allPaused = !!db.prepare('SELECT paused FROM schedule_state WHERE id=1').get().paused
      restore()
      return db
    } catch (error) { db = undefined; store.close(); throw error }
  }
  function restore() {
    if (allPaused) return
    for (const task of db.prepare('SELECT * FROM schedules WHERE paused=0').all()) {
      if (!pending.has(task.id)) arm(task)
    }
  }
  function snapshot() {
    const tasks = db.prepare('SELECT id,sid,message,due,everySeconds,paused,runNow,error,revision FROM schedules ORDER BY due,id').all()
    for (const task of tasks) {
      task.paused = !!task.paused
      task.runNow = !!task.runNow
      task.sending = !!pending.get(task.id)?.sending
    }
    const history = db.prepare('SELECT id,sid,message,due,time,status,error FROM schedule_history ORDER BY seq DESC').all()
    for (const event of history) if (event.error == null) delete event.error
    return { tasks, paused:allPaused, history }
  }
  function record({ id, sid, message, due }, status, error = null) {
    db.prepare(`INSERT INTO schedule_history(id,sid,message,due,time,status,error)
      VALUES(?,?,substr(?,1,256),?,?,?,?)`).run(id,sid,message,due,Date.now(),status,error)
    db.exec('DELETE FROM schedule_history WHERE seq <= (SELECT seq FROM schedule_history ORDER BY seq DESC LIMIT 1 OFFSET 100)')
  }
  function forget(id) {
    clearTimeout(pending.get(id)?.timer)
    pending.delete(id)
  }
  function arm(task, delay = 0) {
    if (closed || allPaused || task.paused) return
    const { id } = task
    // An early run advances this occurrence without changing the ticket or
    // shifting subsequent occurrences, even across a restart or a busy worker.
    const wait = delay || (task.runNow ? 0 : Math.min(30000, Math.max(0,task.due - Date.now())))
    task.timer = setTimeout(() => {
      if (pending.get(id) !== task) return
      if (isShuttingDown()) return arm(task,2000)
      if (!task.runNow && Date.now() < task.due) return arm(task)
      void fire(task)
    },wait)
    task.timer.unref?.()
    pending.set(id,task)
  }
  async function fire(task) {
    const { id, sid, due, message, origin, everySeconds } = task
    const active = () => !closed && pending.get(id) === task
    function retry(delay, recorded = false) {
      forget(id)
      // Retire the old begin callback, including on a transient failure.
      const { timer, sending, ...again } = task
      arm(again,delay)
      if (sending || recorded) changed()
    }
    let result
    try {
      result = await deliver({ id, sid, due, message, origin, everySeconds, runNow:!!task.runNow }, () => {
        if (!active() || task.sending || isShuttingDown()) return false
        task.sending = true
        changed()
        return active()
      })
      if (!active()) return
      if (result?.busy) return retry(2000)
      if (!result?.error && !result?.accepted) throw Error('未收到定时任务回执')
    } catch (error) {
      if (!active()) return
      const reason = `定时任务稍后重试：${error.message}`
      console.warn(reason,id)
      try {
        transaction(db,()=>record(task,'error',reason))
      } catch (failure) { console.warn('定时任务失败记录保存失败',id,failure.message) }
      return retry(30000,true)
    }
    try {
      let next
      transaction(db,()=>{
        if (result.error) {
          db.prepare('UPDATE schedules SET error=?,paused=1,revision=revision+1 WHERE id=?').run(result.error,id)
          record(task,'error',result.error)
          return
        }
        record(task,'delivered')
        if (!everySeconds) db.prepare('DELETE FROM schedules WHERE id=?').run(id)
        else {
          // Skip missed intervals instead of starting many catch-up model turns.
          const period = everySeconds * 1000
          const time = due + Math.max(1,Math.floor((Date.now()-due)/period)+1)*period
          next = db.prepare('UPDATE schedules SET due=?,runNow=0,revision=revision+1 WHERE id=? RETURNING *').get(time,id)
        }
      })
      forget(id)
      if (next) arm(next)
      changed()
    } catch (error) {
      if (!active()) return
      console.warn('定时任务回执保存失败，稍后重试',id,error.message)
      retry(30000)
    }
  }
  function add(sid, input, manual) {
    const { origin, message, everySeconds, callId = manual ? randomUUID() : undefined } = input
    if (!nonempty(sid) || !nonempty(origin) || !nonempty(callId)) throw Error('请提供有效的原会话和分支标识')
    const saved = db.prepare('SELECT * FROM schedules WHERE sid=? AND origin=? AND callId=?').get(sid,origin,callId)
    if (saved) return saved
    const due = manual ? input.due : firstDue(input,Date.now())
    const task = db.prepare('INSERT INTO schedules(id,sid,origin,callId,message,due,everySeconds) VALUES(?,?,?,?,?,?,?) RETURNING *')
      .get(randomUUID(),sid,origin,callId,message.trim(),due,everySeconds ?? null)
    arm(task)
    changed()
    return task
  }
  function cancel(task) {
    transaction(db,()=>{
      db.prepare('DELETE FROM schedules WHERE id=?').run(task.id)
      record(task,'cancelled')
    })
    forget(task.id)
    changed()
  }
  function manage(input) {
    if (closed || isShuttingDown()) throw Error('后台正在退出')
    const { action, id, revision, sid, message, due, everySeconds } = input ?? {}
    if (action === 'upcoming') {
      const tasks = []
      for (const task of pending.values()) {
        if (!task.sending) tasks.push({sid:task.sid, due:task.due, runNow:!!task.runNow})
      }
      return {tasks}
    }
    open()
    if (action === 'list') return snapshot()
    if (action === 'pauseAll' || action === 'resumeAll') {
      const pause = action === 'pauseAll'
      if (allPaused !== pause) {
        db.prepare('UPDATE schedule_state SET paused=? WHERE id=1').run(Number(pause))
        allPaused = pause
        // Already admitted sends must settle. Their next occurrences remain paused.
        if (pause) {
          for (const task of pending.values()) if (!task.sending) forget(task.id)
        } else restore()
        changed()
      }
      return snapshot()
    }
    if (action === 'create' || action === 'update') {
      validate(input)
      if (!Number.isSafeInteger(due) || due <= Date.now() || due > 8640000000000000) throw Error('请提供晚于当前时间的有效执行时间')
      if (action === 'create') {
        add(sid,input,true)
        return snapshot()
      }
    }
    if (!nonempty(id)) throw Error('请提供定时任务 id')
    const task = db.prepare('SELECT * FROM schedules WHERE id=?').get(id)
    if (!task) throw Error('定时任务已执行或已取消')
    if (revision !== task.revision) throw Error('定时任务已变更，请刷新后重试')
    if (pending.get(id)?.sending) throw Error('定时任务正在投递，请稍后再操作')
    if (sid != null && sid !== task.sid) throw Error('不能更换定时任务的原会话')
    if (action === 'cancel') {
      cancel(task)
      return snapshot()
    }
    let next
    if (action === 'update') {
      next = db.prepare(`UPDATE schedules SET message=?,due=?,everySeconds=?,error=NULL,runNow=0,
        revision=revision+1 WHERE id=? RETURNING *`).get(message.trim(),due,everySeconds ?? null,id)
    } else if (action === 'run') {
      if (allPaused || task.paused) throw Error('请先恢复定时任务再立即运行')
      if (task.runNow) throw Error('本期任务已安排立即运行')
      next = db.prepare('UPDATE schedules SET runNow=1,revision=revision+1 WHERE id=? RETURNING *').get(id)
    } else if (action === 'pause' || action === 'resume') {
      const pause = action === 'pause'
      if (!!task.paused === pause) return snapshot()
      next = db.prepare('UPDATE schedules SET paused=?,error=NULL,revision=revision+1 WHERE id=? RETURNING *').get(Number(pause),id)
    } else throw Error('未知的定时任务操作')
    forget(id)
    arm(next)
    changed()
    return snapshot()
  }
  return {
    start() {
      if (existsSync(file)) try { open() } catch (error) { console.warn('定时任务加载失败',error.message) }
    },
    get pending() { return pending.size > 0 },
    manage(input) {
      try { return manage(input) }
      catch (error) {
        if (error.code?.startsWith('ERR_SQLITE')) throw Error(`定时任务数据库操作失败：${error.message}`,{cause:error})
        throw error
      }
    },
    removeSession(sid) {
      if (!db) return
      let removed
      transaction(db,()=>{
        removed = db.prepare('DELETE FROM schedules WHERE sid=?').run(sid).changes
        removed += db.prepare('DELETE FROM schedule_history WHERE sid=?').run(sid).changes
      })
      for (const task of pending.values()) if (task.sid === sid) forget(task.id)
      if (removed) changed()
    },
    request(sid, input) {
      if (closed || isShuttingDown()) throw Error('后台正在退出')
      const { action, id } = input
      const store = open()
      if (action === 'list') return { tasks: store.prepare('SELECT * FROM schedules WHERE sid=? ORDER BY due').all(sid).map(task=>describe(task,allPaused)) }
      if (action === 'cancel') {
        if (!nonempty(id)) throw Error('请提供要取消的任务 id')
        const task = store.prepare('SELECT * FROM schedules WHERE sid=? AND id=?').get(sid,id)
        if (!task) throw Error('本对话没有这个待处理的定时任务')
        const sending = pending.get(id)?.sending
        cancel(task)
        return { id, cancelled:true, ...(sending && { note:'本次已开始投递，可能仍会执行，不再重复' }) }
      }
      if (action !== 'create') throw Error('未知的定时任务操作')
      validate(input)
      return describe(add(sid,input,false),allPaused)
    },
    close() {
      if (closed) return
      closed = true
      for (const id of pending.keys()) forget(id)
      db?.close()
    }
  }
}
