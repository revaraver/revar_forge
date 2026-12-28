import React, { memo, useEffect, useState } from 'react'
import { Film, Play } from 'lucide-react'
import MediaViewer from './MediaViewer.jsx'

// React delegates wheel events passively. Handle only overflowing strips, so a
// wheel over a single picture still scrolls the conversation normally.
export function scrollMedia(node) {
  function wheel(event) {
    if (event.buttons === 2 || event.ctrlKey || !event.deltaY || node.scrollWidth <= node.clientWidth) return
    event.preventDefault()
    event.stopPropagation()
    const unit = event.deltaMode === 1 ? 16 : event.deltaMode === 2 ? node.clientWidth : 1
    node.scrollLeft += (Math.abs(event.deltaX) > Math.abs(event.deltaY) ? event.deltaX : event.deltaY) * unit
  }
  node.addEventListener('wheel', wheel, { passive: false })
  return () => node.removeEventListener('wheel', wheel)
}

function imageError(path) {
  return <span className="oc-error">图片无法加载{path && ` · ${path}`}</span>
}

export default function Image({ block, path, name, video }) {
  const props = { path, name, video: video && (video.sourcePath && !video.sourcePath.startsWith('local://') ? video.sourcePath : path) }
  if (typeof block?.data !== 'string' || !block.data || !/^image\/(png|jpeg|jpg|webp|gif|avif)$/i.test(block.mimeType)) return <ImagePreview {...props}/>
  const data = block.data.replace(/^data:[^;,]+;base64,/, '')
  if (data.startsWith('blob:')) {
    const hash = /^blob:sha256:([a-f0-9]{64})$/.exec(data)?.[1]
    return hash ? <StoredImage key={hash} hash={hash} mimeType={block.mimeType} {...props}/> : <ImagePreview {...props}/>
  }
  return <ImagePreview source={`data:${block.mimeType};base64,${data}`} {...props}/>
}

export const AttachmentImage = memo(function AttachmentImage({ file }) {
  const { image, thumbnail, path } = file
  if (file.kind === 'video') return <ImagePreview video={path} path={path} name={file.name || '视频'}/>
  const name = file.name || '图片'
  if (image) return <Image block={image} path={path} name={name}/>
  if (thumbnail) return <ImagePreview source={thumbnail} path={path} name={name}/>
  // Withdrawing a queued @ mention restores its path without the original file URL.
  return <StoredImage key={path} path={path} name={name}/>
})

// A new digest or file path remounts the reader, so late reads cannot replace a newer image.
function StoredImage({ hash, mimeType, path, name, video }) {
  const [source, setSource] = useState(null)
  useEffect(() => {
    let active = true
    const read = hash ? window.forge.call('readImageBlob', { hash }).then(data => data && `data:${mimeType};base64,${data}`)
      : window.forge.call('attachmentInfo', { path }).then(info => info.url)
    read.then(value => { if (active) setSource(value || '') }, () => { if (active) setSource('') })
    return () => { active = false }
  }, [hash, mimeType, path])
  if (source === null) return <small>正在加载图片…</small>
  return <ImagePreview source={source} path={path} name={name} video={video}/>
}

// Snapshot only the resolved thumbnails in this group, in display order. This
// reuses blob reads and keeps the index stable if history updates mid-preview.
function gallery(button) {
  const group = button.closest('[data-media-group]')
  const buttons = group ? [...group.querySelectorAll('button.oc-image')].filter(b => b.closest('[data-media-group]') === group) : [button]
  return { start: buttons.indexOf(button), items: buttons.map(b => ({source:b.querySelector('img')?.src, video:b.dataset.video})) }
}

function ImagePreview({ source, path, name, video }) {
  const [failed, setFailed] = useState(null)
  const [open, setOpen] = useState(null)
  const thumbnail = source && failed !== source
  if (!thumbnail && !video) return imageError(name || path)
  return <>
    <button type="button" className="oc-image" data-video={video} aria-haspopup="dialog"
      aria-label={video ? `播放视频 ${name || path}` : name && `放大查看 ${name}`}
      onClick={event => setOpen(gallery(event.currentTarget))} title={path || '在页面内放大查看'}>
      {thumbnail && <img loading={name ? 'eager' : 'lazy'} src={source} alt={name || video ? '' : '图片附件'} onError={() => setFailed(source)}/>}
      {video && (thumbnail ? <Play className="oc-video-play" fill="currentColor"/> : <Film/>)}
      {name && <span>{name}</span>}
    </button>
    {open && <MediaViewer {...open} close={() => setOpen(null)}/>}
  </>
}
