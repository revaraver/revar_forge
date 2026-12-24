#!/usr/bin/env node
'use strict'

const path = require('node:path')
const { copyMissing, PACKAGE_ROOT } = require('../../backend/omp-resources.cjs')

function usage() {
  return [
    'Usage: node plugins/migrated-omp/migrate.cjs --target <agentDir> [options]',
    '',
    'Options:',
    '  --source <agentDir>                 Explicit source OMP agent dir (default: bundled package)',
    '  --manifest <file>                  Manifest report path (default: <target>/migrated-omp-manifest.json)',
    '  --include-fingerprint-rewrite      Also copy opt-in krill-gemini-prompt.ts (off by default)',
    '  --dry-run                          Report planned work without writing files',
    '  --json                             Print only a JSON summary',
    '',
    'No default HOME or standalone data directory is used; --target is required.',
  ].join('\n')
}

function parse(argv) {
  const result = { includeFingerprintRewrite: false, dryRun: false, json: false }
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]
    if (arg === '--help' || arg === '-h') return { help: true }
    if (arg === '--include-fingerprint-rewrite') { result.includeFingerprintRewrite = true; continue }
    if (arg === '--dry-run') { result.dryRun = true; continue }
    if (arg === '--json') { result.json = true; continue }
    const key = arg.startsWith('--source=') ? 'source'
      : arg.startsWith('--target=') ? 'target'
        : arg.startsWith('--manifest=') ? 'manifest'
          : arg === '--source' || arg === '--target' || arg === '--manifest' ? arg.slice(2) : null
    if (!key) throw new Error(`未知参数: ${arg}`)
    const value = arg.includes('=') ? arg.slice(arg.indexOf('=') + 1) : argv[++i]
    if (!value || value.startsWith('--')) throw new Error(`缺少参数值: --${key}`)
    result[key] = value
  }
  return result
}

function main() {
  let args
  try {
    args = parse(process.argv.slice(2))
  } catch (error) {
    console.error(error.message)
    console.error(usage())
    process.exitCode = 2
    return
  }
  if (args.help) {
    console.log(usage())
    return
  }
  if (!args.target) {
    console.error('必须显式指定 --target <agentDir>')
    console.error(usage())
    process.exitCode = 2
    return
  }
  try {
    const source = args.source ? path.resolve(args.source) : PACKAGE_ROOT
    const target = path.resolve(args.target)
    const options = {
      includeFingerprintRewrite: args.includeFingerprintRewrite,
      dryRun: args.dryRun,
      ...(args.manifest ? { manifestPath: path.resolve(args.manifest) } : {}),
    }
    const result = copyMissing(source, target, options)
    if (args.json) {
      console.log(JSON.stringify({ manifestPath: result.manifestPath, summary: result.summary }))
    } else {
      const s = result.summary
      console.log(`copied=${s.copied} skipped-existing=${s.skippedExisting} skipped-opt-in=${s.skippedOptIn} excluded-cache=${s.excludedCache} excluded-credential=${s.excludedCredential}`)
      console.log(`manifest=${result.manifestPath}`)
    }
  } catch (error) {
    console.error(error.message)
    process.exitCode = 1
  }
}

if (require.main === module) main()

module.exports = { parse }
