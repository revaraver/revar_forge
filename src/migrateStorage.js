// Run before any window mounts a composer. A crash before the marker leaves
// the originals intact. After it, deleted drafts must never be re-imported.
const marker = 'forge.migration.v1'
const oldDatabase = 'orbit.chat.drafts'
const stores = ['text', 'files']

function request(req) {
  return new Promise((resolve, reject) => {
    req.onsuccess = () => resolve(req.result)
    req.onerror = () => reject(req.error)
  })
}

async function copyDrafts(openDatabase) {
  const source = await request(indexedDB.open(oldDatabase))
  try {
    const target = await openDatabase()
    const from = source.transaction(stores)
    const rows = new Map()
    await Promise.all(stores.map(async name => {
      const store = from.objectStore(name)
      const [keys, values] = await Promise.all([request(store.getAllKeys()), request(store.getAll())])
      keys.forEach((key, i) => {
        if (typeof key !== 'string' || !key.startsWith('orbit.chat.draft.')) throw Error('旧草稿格式无法识别')
        const id = key.replace(/^orbit\./, 'forge.')
        if (!rows.has(id)) rows.set(id, {})
        rows.get(id)[name] = values[i]
      })
    }))
    await new Promise((resolve, reject) => {
      const tx = target.transaction(stores, 'readwrite', { durability: 'strict' })
      tx.oncomplete = resolve
      tx.onabort = () => reject(tx.error)
      const text = tx.objectStore('text'), files = tx.objectStore('files')
      // Treat the text and attachments as one unit. Never mix two revisions.
      for (const [key, row] of rows) {
        const a = text.count(key), b = files.count(key)
        b.onsuccess = () => {
          if (a.result || b.result || localStorage.getItem(key) !== null) return
          for (const name of stores) if (name in row) tx.objectStore(name).put(row[name], key)
        }
      }
    })
  } finally { source.close() }
}

export async function migrateStorage(openDatabase) {
  if (localStorage.getItem(marker)) return
  await navigator.locks.request(marker, async () => {
    if (localStorage.getItem(marker)) return
    const keys = Object.keys(localStorage).filter(key => /^orbit[.:]/.test(key))
    const drafts = (await indexedDB.databases()).some(db => db.name === oldDatabase)
    if (drafts) await copyDrafts(openDatabase)
    for (const key of keys) {
      const next = key.replace(/^orbit/, 'forge')
      if (localStorage.getItem(next) === null) localStorage.setItem(next, localStorage.getItem(key))
    }
    localStorage.setItem(marker, '1')
    for (const key of keys) localStorage.removeItem(key)
    if (drafts) indexedDB.deleteDatabase(oldDatabase)
  })
}
