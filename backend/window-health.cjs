'use strict'

const defaults = { interval: 8000, timeout: 5000, settle: 3000, confirm: 2200, load: 30000, stable: 60000, period: 300000 }

// The Forge caption always has a logo and text, even when a dark terminal fills
// the workspace. Require a uniform near-black caption AND the same blank body.
// Read small regions only. No screenshots, pixel buffers or document text in logs.
function blankColor(image) {
  if (image.isEmpty()) return null
  const bytes = image.toBitmap()
  if (bytes.length < 4) return null
  const color = bytes.readUInt32LE(0)
  if (bytes[0] > 16 || bytes[1] > 16 || bytes[2] > 16) return null
  for (let i = 4; i < bytes.length; i += 4) {
    if (bytes.readUInt32LE(i) !== color) return null
  }
  return color
}

async function blackFrame(win) {
  const [width, height] = win.getContentSize()
  if (width < 300 || height < 200) return false
  const read = async rect => blankColor(await win.webContents.capturePage(rect, { stayHidden: true }))
  const color = await read({ x: 0, y: 0, width: 220, height: 52 })
  if (color === null || win.isDestroyed()) return false
  return color === await read({ x: Math.floor(width / 2) - 80, y: Math.floor(height / 2) - 40, width: 160, height: 80 })
}

function createWindowHealth({ win, log, blocked, prepare, reload, rebuild, timing, budget = { attempts: [] } }) {
  const wc = win.webContents
  const times = { ...defaults, ...timing }
  let timer, sequence = 0, awaiting = 0, disposed = false, mounted = false, crashed = false
  let loadingUntil = Date.now() + times.load, failed = '', healthySince = 0, redraw = false, working = false
  let limited = false, lastBuild, lastFault = 0
  function report(action, reason, details) {
    log('window-health', { window: win.id, action, reason, build: lastBuild, ...details })
  }
  function available() {
    return !disposed && !win.isDestroyed() && win.isVisible() && !win.isMinimized() && !blocked()
  }
  function schedule(ms = times.interval) {
    clearTimeout(timer)
    if (!disposed) timer = setTimeout(probe, ms)
  }
  function cancel() {
    sequence++
    awaiting = 0
    clearTimeout(timer)
  }
  function pause() {
    cancel()
    failed = ''
    redraw = false
    healthySince = 0
    schedule()
  }
  function navigation() {
    cancel()
    mounted = crashed = false
    loadingUntil = Date.now() + times.load
    healthySince = 0
    failed = ''
    redraw = false
    schedule(times.settle)
  }
  function ready(build) {
    cancel()
    lastBuild = build
    mounted = true
    crashed = false
    loadingUntil = 0
    schedule(times.settle)
  }
  function healthy() {
    if (failed || budget.reason) report('recovered', failed || budget.reason, { after: redraw ? 'redraw' : budget.reason ? budget.stage : 'probe' })
    limited = false
    failed = budget.reason = ''
    redraw = false
    healthySince ||= Date.now()
    if (Date.now() - healthySince >= times.stable) budget.stage = ''
    schedule()
  }
  function retry(reason) {
    if (working || !available()) return pause()
    healthySince = 0
    if (failed !== reason) {
      failed = reason
      report('detected', reason, { renderer: wc.getOSProcessId(), mounted, mainRssMB: Math.round(process.memoryUsage().rss / 1048576) })
      if (reason !== 'crashed') return schedule(times.confirm)
    }
    if (!redraw && reason !== 'crashed') {
      redraw = true
      report('redraw', reason)
      wc.invalidate()
      return schedule(times.confirm)
    }
    const now = Date.now()
    budget.attempts = budget.attempts.filter(t => now - t < times.period)
    if (!budget.attempts.length) budget.stage = ''
    if (budget.attempts.length >= 2 || budget.stage === 'rebuild') {
      if (!limited) report('limited', reason)
      limited = true
      return schedule()
    }
    limited = false
    working = true
    const ticket = ++sequence
    const stage = budget.stage === 'reload' ? 'rebuild' : 'reload'
    async function recover() {
      // A crashed or hung renderer cannot flush. Never terminate a shared
      // renderer process, nor stop the broker, a worker or a terminal.
      if (mounted && reason !== 'unresponsive' && !crashed) await prepare()
      if (sequence !== ticket || !available()) return
      budget.attempts.push(Date.now())
      budget.reason = reason
      budget.stage = stage
      report(stage, reason)
      if (stage === 'reload') {
        navigation()
        reload()
      } else rebuild(budget)
    }
    recover().catch(() => {
      if (!disposed) report('deferred', reason, { stage })
    }).finally(() => {
      working = false
      if (sequence === ticket) schedule()
    })
  }
  function probe() {
    if (!available() || working) return pause()
    if (crashed || wc.isCrashed()) return retry('crashed')
    if (Date.now() < loadingUntil && wc.isLoadingMainFrame()) return schedule(times.settle)
    const ticket = awaiting = ++sequence
    const deadline = Date.now() + times.timeout
    timer = setTimeout(() => {
      if (ticket !== awaiting) return
      awaiting = 0
      // System suspend or a stalled main event loop is not evidence against the renderer.
      if (Date.now() - deadline > times.timeout) return pause()
      retry('unresponsive')
    }, times.timeout)
    try { wc.send('forge-window-probe', ticket) }
    catch { cancel(); retry('unresponsive') }
  }
  function pulse(event, ticket, status) {
    if (!awaiting || ticket !== awaiting || event.senderFrame !== wc.mainFrame) return
    clearTimeout(timer)
    awaiting = 0
    if (!available() || status === 'hidden') return pause()
    if (status === 'react') return retry('react')
    if (status === 'empty') {
      if (Date.now() < loadingUntil) return schedule(times.settle)
      return retry('empty')
    }
    if (status !== 'paint') return pause()
    // An unavailable capture alone is never grounds to reload a working page.
    timer = setTimeout(() => { sequence++; schedule() }, times.timeout)
    blackFrame(win).then(black => {
      if (sequence !== ticket) return
      clearTimeout(timer)
      if (black) retry('black')
      else healthy()
    }, () => { if (sequence === ticket) schedule() })
  }
  function fault({ kind, frames } = {}) {
    if (!['react', 'error', 'rejection'].includes(kind)) return
    if (kind !== 'react' && Date.now() - lastFault < 10000) return
    lastFault = Date.now()
    const positions = Array.isArray(frames) ? frames.slice(0, 6).filter(f => typeof f === 'string' && /^[\w.-]{1,96}\.js:\d{1,9}:\d{1,9}$/.test(f)) : []
    report('exception', kind, { frames: positions })
    if (kind === 'react') { cancel(); schedule(times.confirm) }
  }
  function gone() {
    cancel()
    crashed = true
    schedule(times.confirm)
  }
  function wake() {
    if (!working && !awaiting) { cancel(); schedule(times.settle) }
  }
  wc.ipc.on('forge-window-pulse', pulse)
  wc.on('did-start-navigation', (_event, _url, inPlace, main) => { if (main && !inPlace) navigation() })
  win.on('unresponsive', () => { report('unresponsive', 'electron'); wake() })
  win.on('responsive', () => { report('responsive', 'electron'); wake() })
  win.on('restore', wake)
  win.on('show', wake)
  win.on('hide', pause)
  win.on('minimize', pause)
  win.once('closed', () => { disposed = true; cancel() })
  schedule(times.settle)
  return { ready, gone, fault }
}

module.exports = { createWindowHealth }
