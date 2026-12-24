import { fileURLToPath } from 'node:url'
import { configure } from './config.mjs'

const entry = await configure()
process.argv = [process.execPath, fileURLToPath(entry)]
await import(entry.href)
