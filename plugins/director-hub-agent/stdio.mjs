// Kept inside each installable directory so a standalone copy has no sibling dependencies.
import { createInterface } from 'node:readline'

export function tool(name, description, properties, required, run) {
  return { name, description, inputSchema: { type: 'object', properties, required, additionalProperties: false }, run }
}

export async function serve(name, tools) {
  const send = (id, body) => process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id, ...body }) + '\n')
  for await (const line of createInterface({ input: process.stdin, crlfDelay: Infinity })) {
    let message
    try { message = JSON.parse(line) }
    catch { send(null, { error: { code: -32700, message: 'Invalid JSON' } }); continue }
    const { id, method, params = {} } = message ?? {}
    if (id === undefined) continue
    if (method === 'initialize') {
      const versions = ['2025-11-25', '2025-06-18', '2025-03-26', '2024-11-05']
      send(id, { result: { protocolVersion: versions.includes(params?.protocolVersion) ? params.protocolVersion : versions[0],
        capabilities: { tools: {} }, serverInfo: { name, version: '1.0.0' } } })
    } else if (method === 'ping') send(id, { result: {} })
    else if (method === 'tools/list') send(id, { result: { tools } })
    else if (method === 'tools/call') {
      const item = tools.find(t => t.name === params?.name)
      if (!item) { send(id, { error: { code: -32602, message: 'Unknown tool' } }); continue }
      try {
        const args = params.arguments ?? {}
        const { properties, required } = item.inputSchema
        if (typeof args !== 'object' || Array.isArray(args) || Object.keys(args).some(k => !Object.hasOwn(properties, k)) ||
            required.some(k => !Object.hasOwn(args, k))) throw Error('请按工具参数清单提供必填字段')
        const text = JSON.stringify(await item.run(args))
        send(id, { result: { content: [{ type: 'text', text }] } })
      } catch (error) {
        send(id, { result: { isError: true, content: [{ type: 'text', text: error.message }] } })
      }
    } else send(id, { error: { code: -32601, message: 'Method not found' } })
  }
}
