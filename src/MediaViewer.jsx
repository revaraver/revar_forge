import React, { useEffect, useLayoutEffect, useRef, useState } from 'react'
import { createPortal } from 'react-dom'
import { ChevronLeft, ChevronRight, Maximize2, Minimize2, X } from 'lucide-react'
import ZoomImage from './ZoomImage.jsx'

function Video({ path, poster, expanded }) {
  const [url, setUrl] = useState('')
  const [error, setError] = useState('')
  const player = useRef(null)
  useEffect(() => {
    let active = true
    window.forge.call('attachmentInfo', { path }).then(info => {
      if (active) setUrl(info.url)
    }, () => { if (active) setError('视频文件已移动或无法读取') })
    return () => { active = false }
  }, [path])
  useLayoutEffect(() => {
    const video = player.current
    if (video) return () => video.pause()
  }, [url, error])
  if (error) return <div className="oc-video-error">
    {poster && <img src={poster} alt="已保存的视频预览"/>}
    <span role="alert">{error} · {path.split(/[\\/]/).at(-1)}</span>
  </div>
  if (!url) return <span>正在打开视频…</span>
  return <video ref={player} src={url} controls autoPlay playsInline className={expanded ? 'expanded' : undefined}
    onLoadedMetadata={({currentTarget: el}) => el.style.setProperty('--ratio', el.videoWidth / el.videoHeight)}
    onError={() => setError('无法播放视频，请检查文件或编码格式')}/>
}

export default function MediaViewer({ items, start, close }) {
  const dialog = useRef(null)
  const [index, setIndex] = useState(start)
  const [expanded, setExpanded] = useState(false)
  const [failed, setFailed] = useState(false)
  const { source, video } = items[index]
  const label = video ? '视频预览' : '图片预览'
  const fit = expanded ? '还原大小' : '铺满窗口'
  useLayoutEffect(() => {
    const node = dialog.current
    node.showModal()
    return () => node.close()
  }, [])
  function move(step) {
    const next = index + step
    if (next < 0 || next >= items.length) return
    // Keep the dialog keyboard target when a focused player or arrow disappears.
    dialog.current.focus({ preventScroll: true })
    setExpanded(false)
    setFailed(false)
    setIndex(next)
  }
  function keyDown(event) {
    event.stopPropagation()
    if (items.length < 2 || event.altKey || event.metaKey || event.ctrlKey || document.fullscreenElement) return
    if (event.key === 'ArrowLeft' || event.key === 'ArrowRight') {
      event.preventDefault()
      move(event.key === 'ArrowLeft' ? -1 : 1)
    }
  }
  return createPortal(<dialog ref={dialog} className="oc-image-lightbox" aria-label={label} aria-modal="true"
    onKeyDown={keyDown} onWheel={event => event.stopPropagation()}
    onCancel={event => { event.preventDefault(); close() }}
    onClick={event => { event.stopPropagation(); if (event.target === event.currentTarget) close() }}>
    <div className="oc-media-stage" onClick={event => { if (event.target === event.currentTarget) close() }}>
      {video ? <Video key={index} path={video} poster={source} expanded={expanded}/>
        : failed ? <span role="alert">图片无法加载</span>
        : <ZoomImage key={index} source={source} onError={() => setFailed(true)}/>}
    </div>
    <button type="button" className="oc-image-lightbox-close" aria-label={'关闭' + label} title={'关闭' + label + ' (Esc)'} onClick={close}><X/></button>
    {video && <button type="button" className="oc-media-fit" title={fit} aria-label={fit} aria-pressed={expanded} onClick={() => setExpanded(!expanded)}>
      {expanded ? <Minimize2/> : <Maximize2/>}
    </button>}
    {items.length > 1 && <>
      <span className="oc-media-count" aria-live="polite">{index + 1} / {items.length}</span>
      <button type="button" className="oc-media-prev" aria-label="上一个" title="上一个 (←)" disabled={!index} onClick={() => move(-1)}><ChevronLeft/></button>
      <button type="button" className="oc-media-next" aria-label="下一个" title="下一个 (→)" disabled={index === items.length - 1} onClick={() => move(1)}><ChevronRight/></button>
    </>}
    {!video && !failed && <span className="oc-media-help">滚轮缩放　拖动查看　双击复位</span>}
  </dialog>, document.body)
}
