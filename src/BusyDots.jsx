import React from 'react'
import { MotionCovered, setIndicatorClock } from './chatPaint.js'
import stripURL from './busy-frames.png?inline'

// Frame 0 is the still checklist. Frames 1–14 pulse, 15–30 turn clockwise.
let strip
const cache = new Map()
const visible = new Map()
let observer, resize, playing = false, dots = 0, ring = 15

// Tint and scale once per device size and color, never during a clock tick.
function frames(size, color) {
  const key = `${size}/${color}`
  let images = cache.get(key)
  if (images) return images
  const canvas = document.createElement('canvas')
  canvas.width = size
  canvas.height = size * (strip.naturalHeight / strip.naturalWidth)
  const ctx = canvas.getContext('2d', {willReadFrequently:true})
  ctx.drawImage(strip, 0, 0, size, canvas.height)
  ctx.globalCompositeOperation = 'source-in'
  ctx.fillStyle = color
  ctx.fillRect(0, 0, size, canvas.height)
  images = Array.from({length:canvas.height / size}, (_, i) => ctx.getImageData(0, i * size, size, size))
  if (cache.size >= 8) cache.delete(cache.keys().next().value)
  cache.set(key, images)
  return images
}

function paint(icon) {
  icon.ctx.putImageData(icon.images[icon.dots ? dots : ring], 0, 0)
}

function prepare(canvas) {
  if (!visible.has(canvas) || !strip.naturalWidth || document.hidden) return
  const size = Math.round(canvas.clientWidth * devicePixelRatio)
  if (!size) return
  const images = frames(size, getComputedStyle(canvas).color)
  const icon = visible.get(canvas)
  if (icon.images === images && playing) return
  if (canvas.width !== size) canvas.width = canvas.height = size
  icon.images = images
  paint(icon)
}

function refresh() {
  for (const canvas of visible.keys()) prepare(canvas)
}

function advance() {
  dots = dots % 14 + 1
  ring = ring === 30 ? 15 : ring + 1
  for (const icon of visible.values()) if (!icon.covered && icon.images) paint(icon)
}

function sync() {
  // A dialog covers the workspace without changing its intersection rectangles.
  let exposed = false
  for (const [canvas, icon] of visible) {
    icon.covered = canvas.hasAttribute('data-covered')
    if (!icon.covered) exposed = true
  }
  const active = !document.hidden && document.documentElement.dataset.motion === 'full' && exposed
  if (active === playing) return
  playing = active
  dots = active ? 1 : 0
  ring = 15
  setIndicatorClock(active ? advance : null)
  if (!document.hidden) for (const icon of visible.values()) if (icon.images) paint(icon)
}

function observe(canvas) {
  if (!observer) {
    strip = new Image()
    strip.onload = refresh
    strip.src = stripURL
    resize = new ResizeObserver(entries => {
      for (const {target} of entries) prepare(target)
    })
    observer = new IntersectionObserver(entries => {
      for (const {target, isIntersecting} of entries) {
        if (isIntersecting && target.isConnected) {
          const ctx = target.getContext('2d', {willReadFrequently:true})
          visible.set(target, {ctx, dots:target.dataset.variant === 'dots'})
          prepare(target)
        } else visible.delete(target)
      }
      sync()
    })
    document.addEventListener('visibilitychange', () => { refresh(); sync() })
    matchMedia('(prefers-color-scheme: dark)').addEventListener('change', refresh)
    new MutationObserver(() => { refresh(); sync() }).observe(document.documentElement, {attributeFilter:['data-motion','data-theme']})
  }
  const button = canvas.closest('button')
  const recolor = () => prepare(canvas)
  button?.addEventListener('pointerenter', recolor)
  button?.addEventListener('pointerleave', recolor)
  observer.observe(canvas)
  resize.observe(canvas, {box:'device-pixel-content-box'})
  return () => {
    button?.removeEventListener('pointerenter', recolor)
    button?.removeEventListener('pointerleave', recolor)
    observer.unobserve(canvas)
    resize.unobserve(canvas)
    if (visible.delete(canvas)) sync()
  }
}

export default function BusyDots({size = 16, className = '', 'aria-label': label, variant}) {
  const covered = React.useContext(MotionCovered)
  React.useLayoutEffect(sync, [covered])
  return <canvas key={variant} ref={observe} data-covered={covered || undefined} data-variant={variant} className={className ? `busy-dots ${className}` : 'busy-dots'} style={{'--busy-size':`${size}px`}}
    role={label ? 'img' : undefined} aria-label={label} aria-hidden={label ? undefined : true}/>
}
