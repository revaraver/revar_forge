import { lstatSync, readdirSync, watch } from 'node:fs'
import { homedir } from 'node:os'
import { basename, dirname, join, sep } from 'node:path'
import { directories, registeredProgram } from './locate.mjs'

const windows = process.platform === 'win32'
const key = name => windows ? name.toLowerCase() : name
const dataName = 'revar_forge-data'
const report = error => console.warn('[revar_forge] 自动发现监听失败', error.message)

function targets(base, env, sandbox, dataDir) {
  const directory = directories(sandbox)
  const filters = new Map()
  // A missing branch shares one shallow watch with all its siblings. Advance
  // to the next component after creation, never to the root of a volume.
  function add(parent, name) {
    let dir = directory(parent)
    while (!dir && parent !== dirname(parent)) {
      name = basename(parent)
      parent = dirname(parent)
      dir = directory(parent)
    }
    if (!dir || dir === dirname(dir)) return
    if (dataDir && (key(dir) === key(dataDir) || key(dir).startsWith(key(dataDir) + sep))) return
    if (!filters.has(dir)) filters.set(dir, new Set())
    filters.get(dir).add(key(name))
  }

  const home = env.USERPROFILE || (!sandbox && windows && homedir())
  const local = env.LOCALAPPDATA || (home && join(home, 'AppData/Local'))
  if (local) {
    const forge = join(local, 'revar_forge')
    const commands = join(forge, 'commands')
    add(local, 'revar_forge')
    add(forge, 'commands')
    add(commands, 'package')
    add(commands, 'registration.json')
    for (const program of [registeredProgram(directory(commands), directory), directory(join(commands, 'package'))]) {
      if (program) add(dirname(program), dataName)
    }
    const registry = directory(forge)
    const names = filters.get(registry)
    if (names) {
      // Keep the names of existing links so deletion is observable too.
      names.add('fomp-*')
      try {
        for (const entry of readdirSync(registry, { withFileTypes: true })) {
          if (entry.isSymbolicLink() && /^fomp-/i.test(entry.name)) names.add(key(entry.name))
        }
      } catch (error) { report(error) }
    }
  }

  if (dataDir) add(dirname(dataDir), basename(dataDir))
  let nearby = directory(base)
  for (let up = 0; nearby && up <= 3 && nearby !== dirname(nearby); up++) {
    add(nearby, dataName)
    if (up <= 1) {
      add(join(nearby, 'revar_forge'), dataName)
      add(join(nearby, 'revar_forge/revar_forge'), dataName)
    }
    nearby = directory(dirname(nearby))
  }
  return filters
}

export function watchForge({ base, status, refresh, env = process.env }) {
  const sandbox = process.env.MAGPIE_TEST_SANDBOX || env.MAGPIE_TEST_SANDBOX
  const pinned = () => status.manual || env.FORGE_PRIVATE_ROOT || status.source === 'FORGE_PRIVATE_ROOT'
  const watchers = new Set()
  let timer
  let dataDir = status.dataDir
  function close() {
    clearTimeout(timer)
    for (const watcher of watchers) watcher.close()
    watchers.clear()
  }
  function rescan() {
    close()
    if (pinned()) return
    try {
      status = refresh()
      // Keep the last parent while its data directory is missing.
      if (status.dataDir) dataDir = status.dataDir
    } catch (error) { report(error) }
    subscribe()
  }
  function subscribe() {
    if (pinned()) return
    let filters
    try { filters = targets(base, env, sandbox, dataDir) } catch (error) { return report(error) }
    for (const [dir, names] of filters) {
      try {
        const watcher = watch(dir, { persistent: false }, (event, name) => {
          // Content/mtime changes include our own profile and entry writes.
          if (!watchers.has(watcher) || !name || (event !== 'rename' && key(name) !== 'registration.json')) return
          if (!names.has(key(name))) {
            if (!names.has('fomp-*') || !/^fomp-/i.test(name)) return
            try {
              if (!lstatSync(join(dir, name), { throwIfNoEntry: false })?.isSymbolicLink()) return
            } catch (error) { return report(error) }
          }
          clearTimeout(timer)
          timer = setTimeout(rescan, 150)
          timer.unref()
        })
        watcher.on('error', report)
        watchers.add(watcher)
      } catch (error) { report(error) }
    }
  }
  if (windows || sandbox) subscribe()
  return close
}
