import { createInterface } from 'node:readline'
import { Readable } from 'node:stream'

// Keep authorization in this process. Neither the manifest nor the generated
// worker configuration contains the header value.
export async function bridge(endpoint, variable) {
  const token = process.env[variable]?.trim()
  if (!token || /\s/.test(token)) throw Error('请在运行环境设置 ' + variable)
  const send = value => process.stdout.write(JSON.stringify(value) + '\n')
  let session, protocol
  for await (const line of createInterface({ input: process.stdin, crlfDelay: Infinity })) {
    let message
    try { message = JSON.parse(line) }
    catch { send({ jsonrpc: '2.0', id: null, error: { code: -32700, message: 'Invalid JSON' } }); continue }
    const request = message?.id !== undefined && typeof message.method === 'string'
    let problem = 'MCP 请求未完成，请检查服务和授权'
    try {
      const headers = { 'Content-Type': 'application/json', Accept: 'application/json, text/event-stream', Authorization: 'Bearer ' + token }
      if (session) headers['Mcp-Session-Id'] = session
      if (protocol) headers['MCP-Protocol-Version'] = protocol
      const response = await fetch(endpoint, { method: 'POST', headers, body: line, redirect: 'error', signal: AbortSignal.timeout(300000) })
      if (!response.ok || !request) {
        await response.body?.cancel()
        if (!request) continue
        problem = 'MCP HTTP ' + response.status + (response.status === 401 ? '，请更新 ' + variable : '')
        throw Error()
      }
      function forward(reply) {
        if (reply?.jsonrpc !== '2.0' || (reply.id !== undefined && reply.id !== message.id)) throw Error()
        if (message.method === 'initialize' && reply.result) {
          session = response.headers.get('mcp-session-id')
          protocol = reply.result.protocolVersion
        }
        send(reply)
        return reply.id === message.id
      }
      if (response.headers.get('content-type')?.includes('text/event-stream')) {
        let data = [], done = false
        const stream = Readable.fromWeb(response.body)
        try {
          for await (const part of createInterface({ input: stream, crlfDelay: Infinity })) {
            if (part.startsWith('data:')) data.push(part.slice(5).trimStart())
            if (!part && data.length) {
              done = forward(JSON.parse(data.join('\n')))
              data = []
              if (done) break
            }
          }
          if (!done && data.length) done = forward(JSON.parse(data.join('\n')))
          if (!done) throw Error()
        } finally { stream.destroy() }
      } else if (!forward(await response.json())) throw Error()
    } catch {
      if (request) send({ jsonrpc: '2.0', id: message.id, error: { code: -32000, message: problem } })
    }
  }
}
