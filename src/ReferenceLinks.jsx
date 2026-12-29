import React, { createContext, useContext, useEffect, useRef, useState } from 'react'
import { ScanText } from 'lucide-react'
import { parseReference, references } from './references.mjs'
import './references.css'

export const ReferenceDirectory = createContext(null)
export const SessionDirectory = createContext(null)

// Coalesce mounted references per directory. No per-token synchronous IPC or
// recursive directory search, even when a long transcript first becomes visible.
const candidates = new Map(), titles = new Map()
function probe(cwd, path, resolveOnly = false) {
  const probes = resolveOnly ? titles : candidates
  let batch = probes.get(cwd)
  if (!batch) {
    batch = new Map()
    probes.set(cwd, batch)
    queueMicrotask(async () => {
      probes.delete(cwd)
      const paths = [...batch.keys()]
      for (let i = 0; i < paths.length; i += 64) {
        const slice = paths.slice(i, i + 64)
        let result
        try { result = await window.forge.call('probeReferences', { cwd, paths: slice, fullPaths:true, resolveOnly }) } catch {}
        slice.forEach((key, j) => batch.get(key).resolve(result?.[j]))
      }
    })
  }
  if (!batch.has(path)) batch.set(path, Promise.withResolvers())
  return batch.get(path).promise
}

function LocalCandidate({ path, children, ...props }) {
  const cwd = useContext(ReferenceDirectory)
  const [verified, setVerified] = useState(null)
  useEffect(() => {
    let active = true
    probe(cwd, path).then(found => { if (active) setVerified(found ? { cwd, path, found } : null) })
    return () => { active = false }
  }, [cwd, path])
  return verified?.cwd === cwd && verified?.path === path ? <Anchor {...props} resolved={verified.found}>{children}</Anchor> : children
}

export function linkPaths() {
  function visit(node) {
    if (!node.children || node.type === 'link' || node.type === 'linkReference') return
    node.children = node.children.flatMap(child => {
      if (child.type === 'text') return references(child.value).map(({ value, url }) => {
        const label = { type: 'text', value }
        return url ? { type: 'link', url, children: [label], data: { hProperties: { 'data-forge-auto': true } } } : label
      })
      // Skip inline code nested in an existing Markdown link.
      if (child.type === 'inlineCode') child.data = { hProperties: { 'data-forge-code': true } }
      visit(child)
      return child
    })
  }
  return visit
}

const inlineBadges = {
  ts: ['TS', 'ts'], mts: ['TS', 'ts'], cts: ['TS', 'ts'],
  tsx: ['⚛', 'jsx'], jsx: ['⚛', 'jsx'],
  js: ['JS', 'js'], mjs: ['JS', 'js'], cjs: ['JS', 'js'],
  json: ['{}', 'json'], jsonc: ['{}', 'json'], jsonl: ['{}', 'json'],
  css: ['{}', 'css'], scss: ['{}', 'css'], html: ['<>', 'html'],
  py: ['PY', 'py'], md: ['MD', 'md'], yml: ['YML', 'yml'], yaml: ['YML', 'yml'],
  sh: ['SH', 'sh'], bash: ['SH', 'sh'], cmd: ['CMD', 'sh'], bat: ['BAT', 'sh'], ps1: ['PS', 'sh'],
  ahk: ['AHK', 'ahk'], rs: ['RS', 'rs'], go: ['GO', 'go'], c: ['C', 'c'], cpp: ['C++', 'c'], cu: ['CU', 'c']
}
function pathBadge(path) {
  if (typeof path !== 'string') return null
  const base = path.split(/[\\/]/).pop() || ''
  const clean = base.replace(/:\d+(?:-\d+)?$/, '')
  const dot = clean.lastIndexOf('.')
  return dot > 0 ? (inlineBadges[clean.slice(dot + 1).toLowerCase()] || null) : null
}

// Keep the original reference for navigation. Only the native tooltip needs
// the full destination. Older desktop processes return booleans from probe.
function FileLink({ href, path, resolved, children }) {
  const cwd = useContext(ReferenceDirectory)
  const [result, setResult] = useState(null)
  const absolute = /^[a-z]:[\\/]|^[\\/]{2}/i.test(path)
  useEffect(() => {
    if (absolute || resolved) return
    let active = true
    probe(cwd, path, true).then(dest => {
      if (active && typeof dest === 'string') setResult({ cwd, path, dest })
    })
    return () => { active = false }
  }, [cwd, path, absolute, resolved])
  const dest = typeof resolved === 'string' ? resolved : result?.cwd === cwd && result?.path === path ? result.dest : null
  const fallback = absolute || !cwd || /^(?:~|[\\/])/.test(path) ? path : `${cwd.replace(/[\\/]+$/, '')}/${path}`.replaceAll('/', '\\')
  const badge = pathBadge(path)
  return <a href="#" draggable={false} data-forge-ref={href} data-badge={badge?.[0]} data-ext={badge?.[1]} title={dest || fallback}>{children}</a>
}

function Anchor({ href, children, tool, auto, resolved }) {
  const ref = parseReference(href)
  if (!ref) return children
  const file = ref.kind === 'file'
  if (auto && file && !ref.resource && !ref.pattern) return <LocalCandidate path={ref.path} href={href} tool={tool}>{children}</LocalCandidate>
  const link = file && !ref.resource && !ref.pattern
    ? <FileLink href={href} path={ref.path} resolved={resolved}>{children}</FileLink>
    : <a href="#" draggable={false} data-forge-ref={href} title={href}>{children}</a>
  if (!tool || !file || ref.pattern) return link
  return <span className="or-path">{link}
    <button className="icon" type="button" data-forge-ref={href} data-forge-preview="" title="内置预览" aria-label={`预览 ${href}`}><ScanText/></button>
  </span>
}

export function Link({ href, children, 'data-forge-auto': auto }) {
  if (!href) return children
  if (auto) return <Anchor href={href} auto>{children}</Anchor>
  const links = references(href, 'path').filter(part => part.url)
  if (links.length < 2) return <Anchor href={href}>{children}</Anchor>
  if (children === href) return <ReferenceText text={href} mode="path"/>
  return <>{children}（<ReferenceText text={href} mode="path"/>）</>
}

export function ReferenceText({ text, mode, tool }) {
  return references(text, mode).map(({ value, url }, i) => url ? <Anchor key={i} href={url} tool={tool} auto={mode !== 'path'}>{value}</Anchor> : value)
}

export function pathMessage(error) {
  const message = String(error?.message || error).replace(/^Error invoking remote method '[^']+': (?:Error: )?/, '')
  if (/ENOENT|ENOTDIR/.test(message)) return '找不到该文件或目录，可能已被移动或删除'
  if (/EACCES|EPERM/.test(message)) return '没有访问此文件或目录的权限'
  return message
}

export function previewTab(path, selector) {
  return { kind: 'file', path, selector, title: path.split(/[\\/]/).pop() || path }
}

export function useChatLinks({ id, file, cwd, openTab, toast, onLocateSession }) {
  const directory = useContext(SessionDirectory)
  async function open(raw, menu, preview) {
    const ref = parseReference(raw)
    if (!ref) return
    if ((menu && ref.kind === 'browser') || ref.kind === 'virtual') {
      await navigator.clipboard.writeText(raw)
      return toast(ref.kind === 'virtual' ? '已复制资源地址，可粘贴到 OMP 中查看' : '已复制链接')
    }
    if (id?.startsWith('hermes:') && (ref.kind === 'session' || ref.resource === 'local')) {
      await navigator.clipboard.writeText(raw)
      return toast('已复制引用。Hermes 历史没有对应的 Forge 会话资源。')
    }
    if (ref.kind === 'session') {
      const legacy = id?.startsWith('legacy:')
      const target = !legacy && directory?.get(ref.id)
      if (target?.source === 'omp') return onLocateSession({ id: target.id, sid: target.sid || target.id })
      const sessions = await window.forge.call(legacy ? 'legacyList' : 'history')
      const found = sessions.filter(item => {
        const key = legacy ? item.originalId : item.id
        return key === ref.id || (item.cwd === cwd && key.startsWith(ref.id))
      })
      if (found.length !== 1) return toast(found.length ? '多个会话使用此前缀，请指定完整会话 ID' : '当前项目中找不到该会话')
      return onLocateSession({ id: found[0].id, sid: found[0].id })
    }
    if (ref.kind==='browser' && localStorage.getItem('forge.browser')!=='internal') return window.forge.call('path',{path:ref.url,action:'open'})
    if (ref.kind !== 'file') return openTab(ref)
    const { path, resource, selector, pattern } = ref
    let journal = file
    if (resource === 'local' && !journal) {
      const sessions = await window.forge.call('history')
      journal = sessions.find(item => item.id === id)?.file
    }
    const params = { path, reference: true, cwd, resource, file: resource === 'local' ? journal : undefined, id }
    if (pattern) return openTab({ kind: 'file', pattern: params, key: `glob:${resource || ''}:${cwd}:${path}`, selector, title: path })
    const result = await window.forge.call('path', { ...params, action: menu ? 'menu' : preview ? 'preview' : 'open' })
    if (result?.action === 'preview') openTab(previewTab(result.path, selector))
  }
  return useReferenceActions(open, toast, id, cwd)
}

export function useReferenceActions(open, toast, id, cwd) {
  const timer = useRef()
  const down = useRef()
  useEffect(() => () => clearTimeout(timer.current), [cwd, id])
  function activate(event) {
    const link = event.target.closest('[data-forge-ref]')
    if (!link) return
    event.preventDefault()
    clearTimeout(timer.current)
    const menu = event.type === 'contextmenu'
    if (window.getSelection()?.toString() || (!menu && event.detail > 1)) return
    if (!menu && event.detail && down.current && (down.current.moved || Math.hypot(event.clientX - down.current.x, event.clientY - down.current.y) > 4)) return
    const raw = link.dataset.forgeRef
    const preview = link.hasAttribute('data-forge-preview') || event.ctrlKey || event.metaKey || localStorage.getItem('forge.link')==='preview'
    const run = () => open(raw, menu, preview).catch(error => toast(pathMessage(error)))
    if (menu || !event.detail || link.hasAttribute('data-forge-preview')) run()
    else timer.current = setTimeout(() => {
      if (link.isConnected && link.dataset.forgeRef === raw && !window.getSelection()?.toString()) run()
    }, 500)
  }
  return {
    onPointerDown(e) { clearTimeout(timer.current); down.current = { x: e.clientX, y: e.clientY } },
    onPointerMove(e) {
      const start = down.current
      if (start && e.buttons === 1 && !start.moved && Math.hypot(e.clientX - start.x, e.clientY - start.y) > 4) start.moved = true
    },
    onClick: activate, onContextMenu: activate
  }
}
