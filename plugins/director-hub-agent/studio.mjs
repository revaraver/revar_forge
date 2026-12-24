import { createServer } from 'node:http'
import { readFile } from 'node:fs/promises'
import { createInterface } from 'node:readline'
import { bootstrap, dataRoot, start, stage, learn, lookup } from './hub.mjs'

const port = process.env.FORGE_SERVICE_PORT ?? '17920'
if (!/^[1-9]\d{0,4}$/.test(port) || Number(port) > 65535) throw Error('导演台端口无效')
dataRoot()
const host = `127.0.0.1:${port}`
const origin = `http://${host}`
const index = await readFile(new URL('./index.html', import.meta.url))
const client = await readFile(new URL('./client.mjs', import.meta.url))
async function body(req) {
  const chunks = []
  let bytes = 0
  for await (const chunk of req) {
    bytes += chunk.length
    if (bytes > 65536) throw Error('请求过大')
    chunks.push(chunk)
  }
  const value = JSON.parse(Buffer.concat(chunks).toString())
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw Error('提交内容格式错误')
  return value
}
const server = createServer(async (req, res) => {
  res.setHeader('Cache-Control', 'no-store')
  res.setHeader('X-Content-Type-Options', 'nosniff')
  res.setHeader('Content-Security-Policy', "default-src 'self'; style-src 'unsafe-inline'; frame-ancestors 'none'; base-uri 'none'; form-action 'self'")
  const json = (value, status = 200) => {
    res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8' })
    res.end(JSON.stringify(value))
  }
  try {
    if (req.headers.host !== host || (req.headers.origin && req.headers.origin !== origin)) return json({ error: '仅支持本地访问' }, 403)
    const { pathname, searchParams } = new URL(req.url, origin)
    const query = Object.fromEntries(searchParams)
    if (req.method === 'GET') {
      if (pathname === '/api/health') return json({ ok: true, name: 'director-hub-agent', port: Number(port), pid: process.pid })
      if (pathname === '/' || pathname === '/client.mjs') {
        res.writeHead(200, { 'Content-Type': pathname === '/' ? 'text/html; charset=utf-8' : 'text/javascript; charset=utf-8' })
        return res.end(pathname === '/' ? index : client)
      }
      if (pathname === '/api/bootstrap') return json(await bootstrap())
      if (pathname === '/api/stage') return json(await stage(query))
      if (pathname === '/api/lookup') {
        const offset = Number(query.offset ?? 0)
        if (!Number.isSafeInteger(offset) || offset < 0) throw Error('分页位置无效')
        return json(await lookup(query, offset))
      }
    }
    if (req.method === 'POST') {
      if (req.headers['content-type']?.split(';')[0] !== 'application/json') return json({ error: '仅支持 JSON' }, 415)
      if (pathname === '/api/session/start') return json(await start(await body(req)))
      if (pathname === '/api/learn') return json(await learn(await body(req)))
    }
    json({ error: '未找到接口' }, 404)
  } catch (error) {
    if (error.code === 'ENOENT') return json({ error: '计划不存在，请刷新列表' }, 404)
    if (error.code) return json({ error: '无法读写导演台工作目录' }, 500)
    json({ error: error instanceof SyntaxError ? 'JSON 数据格式错误' : error.message }, 400)
  }
})
server.listen(Number(port), '127.0.0.1')
function stop() { server.close(() => process.exit(0)) }
process.once('SIGINT', stop)
process.once('SIGTERM', stop)
process.on('message', message => { if (message === 'shutdown') stop() })
if (!process.stdin.isTTY) createInterface({ input: process.stdin }).on('line', line => { if (line === 'shutdown') stop() })
