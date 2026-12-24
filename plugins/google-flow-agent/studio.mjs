import { tracingChannel } from 'node:diagnostics_channel'
import { createInterface } from 'node:readline'
import { configure } from './config.mjs'

// Import after configuring the environment. The upstream studio CLI opens a browser.
const entry = await configure()
const { LocalCore } = await import(new URL('./core.js', entry))
const { startServer, PORT } = await import(new URL('./server.js', entry))
const core = new LocalCore()
// startServer only returns the owner role. Observe our own listener during startup
// so shutdown can drain HTTP requests without changing the external installation.
const channel = tracingChannel('net.server.listen').asyncEnd
let server
function capture({ server: listener }) {
  const address = listener.address()
  if (address?.address === '127.0.0.1' && address.port === PORT) server = listener
}
channel.subscribe(capture)
let role
try { role = await startServer(core) } finally { channel.unsubscribe(capture) }
if (role === 'none') throw Error(`Flow 端口 ${PORT} 已被其他程序占用`)
if (role === 'client') {
  console.error('Flow Studio 已由其他进程提供，请通过 /api/health 核对服务')
} else if (role === 'owner') {
  let stopping = false
  function stop() {
    if (stopping) return
    stopping = true
    function drain() {
      if (core.queue?.list().some(job => ['running','queued'].includes(job.status))) {
        setTimeout(drain, 500)
      } else process.exit(0)
    }
    if (server) server.close(drain)
    else drain()
  }
  process.once('SIGINT', stop)
  process.once('SIGTERM', stop)
  process.on('message', message => { if (message === 'shutdown') stop() })
  if (!process.stdin.isTTY) createInterface({ input: process.stdin }).on('line', line => { if (line === 'shutdown') stop() })
} else throw Error('flow-mcp 启动结果无效')
