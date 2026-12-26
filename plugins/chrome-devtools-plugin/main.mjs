import { delimiter, isAbsolute, join, resolve } from 'node:path'
import { existsSync, readFileSync, statSync } from 'node:fs'
import { pathToFileURL } from 'node:url'

// npm places its launchers beside node_modules on Windows, in bin on Unix.
// Resolve the declared JS bin directly without invoking a shell or installer.
function installed() {
  for (const dir of (process.env.PATH || '').split(delimiter)) {
    if (!isAbsolute(dir)) continue
    const root = process.platform === 'win32' ? dir : resolve(dir, '../lib')
    const folder = join(root, 'node_modules', 'chrome-devtools-mcp')
    const file = join(folder, 'package.json')
    if (!existsSync(file)) continue
    const { bin } = JSON.parse(readFileSync(file, 'utf8'))
    const script = typeof bin === 'string' ? bin : bin?.['chrome-devtools-mcp']
    if (script) return resolve(folder, script)
  }
}
const entry = process.env.FORGE_CHROME_DEVTOOLS_ENTRY || installed()
if (!entry || !isAbsolute(entry) || !/\.[cm]?js$/i.test(entry) || !statSync(entry, { throwIfNoEntry: false })?.isFile()) {
  throw Error('请将 FORGE_CHROME_DEVTOOLS_ENTRY 设为 chrome-devtools-mcp 的 JS 可执行入口绝对路径')
}
delete process.env.OBSIDIAN_API_KEY
delete process.env.COLAB_ACCESS_TOKEN
process.argv = [process.execPath, entry, '--isolated', '--headless', '--no-usage-statistics', '--no-performance-crux']
await import(pathToFileURL(entry).href)
