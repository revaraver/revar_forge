import { bridge } from './http.mjs'

const port = process.env.FORGE_OBSIDIAN_PORT || '27123'
if (!/^\d{1,5}$/.test(port) || +port < 1 || +port > 65535) throw Error('Obsidian 端口无效')
await bridge('http://127.0.0.1:' + port + '/mcp/', 'OBSIDIAN_API_KEY')
