'use strict'
const path = require('node:path')
const { randomUUID } = require('node:crypto')
const { createProjectIndex } = require('./history.cjs')
const { createHistoryPages } = require('./history-pages.cjs')

const legacyId = id => `legacy:${id}`

function createLegacyHistory(agent) {
  if (typeof agent !== 'string' || !agent.trim()) throw Error('缺少原 OMP agent 目录')
  agent = path.resolve(agent)
  const root = path.join(agent, 'sessions')
  const index = createProjectIndex(root, agent)
  const pages = createHistoryPages(root, {legacyAgent:agent})

  async function list() {
    const records = await index.records()
    return records.map(({row:{id, parent, sid, held, ...row}, changed}) => {
      const session = {
        ...row, source:'omp-legacy', id:legacyId(id), originalId:id, changed,
        parent:parent ? legacyId(parent) : undefined
      }
      // promptTimes gets the trusted root from the index, never from IPC.
      return Object.defineProperty(session, 'legacyAgent', {value:agent})
    })
  }

  async function search({text}) {
    return (await index.search({text})).map(legacyId)
  }

  async function locate(id) {
    if (typeof id !== 'string' || !id.startsWith('legacy:') || /[\\/\0]/.test(id)) throw Error('旧历史会话标识无效')
    const row = (await index.projectRows()).find(row => legacyId(row.id) === id)
    if (!row) throw Error('未找到旧 OMP 会话，请刷新历史记录')
    return row
  }

  async function open(owner, {id, file} = {}) {
    if (file !== undefined) throw Error('旧历史只能按会话标识打开，不能指定文件')
    const row = await locate(id)
    // Only the journal reader sees the original ID. Keep both public IDs in sync.
    const snapshot = await pages.offline(owner, {file:row.file, sid:row.id})
    snapshot.state.sessionId = id
    return {...snapshot, sid:id}
  }

  // Rebuild the full persisted current branch without leaving a window index
  // behind. Each page re-verifies the opened file and identities, so a source
  // replaced while reading fails instead of mixing two conversations.
  async function messages({id, file} = {}) {
    if (file !== undefined) throw Error('旧历史只能按会话标识读取，不能指定文件')
    const row = await locate(id)
    const owner = `messages:${randomUUID()}`
    try {
      const snapshot = await pages.offline(owner, {file:row.file, sid:row.id}, true)
      const before = snapshot.historyPage?.before ?? 0
      const chunks = [before ? snapshot.messages.slice(before) : snapshot.messages]
      let cursor = before
      while (cursor) {
        const page = await pages.page(owner, {token:snapshot.historyPage.token, before:cursor})
        chunks.unshift(page.messages)
        cursor = page.from
      }
      return chunks.flat()
    } finally {
      pages.release(owner)
    }
  }

  function release(owner, token) {
    // Only window teardown omits the token. An empty suffix after 'legacy:'
    // must not release every other open journal in that window.
    if (token === undefined || token) pages.release(owner, token)
  }

  return {list, search, open, messages, page:pages.page, find:pages.find, release}
}

module.exports = {createLegacyHistory}
