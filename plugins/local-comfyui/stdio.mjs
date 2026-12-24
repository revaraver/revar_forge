// Kept inside each installable directory so a standalone copy has no sibling dependencies.
import { createInterface } from 'node:readline'

export function tool(name, description, properties, required, run) {
  return { name, description, inputSchema: { type: 'object', properties, required, additionalProperties: false }, run }
}

function check(value,schema,key) {
  const fail = reason => { throw Error(key+' '+reason) }
  if (schema.type==='array') {
    if (!Array.isArray(value) || value.length>schema.maxItems) fail('列表长度或格式无效')
    if (schema.items) value.forEach((item,i)=>check(item,schema.items,key+'['+i+']'))
  } else if (schema.type==='object') {
    if (!value || typeof value!=='object' || Array.isArray(value)) fail('应为对象')
    if (schema.required?.some(k=>!Object.hasOwn(value,k))) fail('缺少必填字段')
    if (schema.properties) for (const [k,v] of Object.entries(value)) {
      if (!Object.hasOwn(schema.properties,k)) fail('未知字段 '+k)
      check(v,schema.properties[k],key+'.'+k)
    }
  } else if (schema.type==='integer' || schema.type==='number') {
    if (!Number.isFinite(value) || (schema.type==='integer' && !Number.isSafeInteger(value)) || value<schema.minimum || value>schema.maximum) fail('数值无效或超出范围')
  } else if (typeof value!==schema.type || (schema.minLength && !value.trim())) fail('格式无效')
  if (schema.enum && !schema.enum.includes(value)) fail('可选值为 '+schema.enum.join(', '))
}

export async function serve(name, tools, version) {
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
        capabilities: { tools: {} }, serverInfo: { name, version } } })
    } else if (method === 'ping') send(id, { result: {} })
    else if (method === 'tools/list') send(id, { result: { tools } })
    else if (method === 'tools/call') {
      const item = tools.find(t => t.name === params?.name)
      if (!item) { send(id, { error: { code: -32602, message: 'Unknown tool' } }); continue }
      try {
        const args = params.arguments ?? {}
        check(args,item.inputSchema,params.name)
        const text = JSON.stringify(await item.run(args))
        send(id, { result: { content: [{ type: 'text', text }] } })
      } catch (error) {
        send(id, { result: { isError: true, content: [{ type: 'text', text: error.message }] } })
      }
    } else send(id, { error: { code: -32601, message: 'Method not found' } })
  }
}
