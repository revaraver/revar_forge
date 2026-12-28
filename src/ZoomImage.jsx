import React, { useLayoutEffect, useRef } from 'react'

function keepVisible(offset, size, viewport) {
  // Leave a reachable part of the image even after a long drag or a window resize.
  const limit = (viewport + size) / 2 - Math.min(64, size, viewport / 2)
  return Math.max(-limit, Math.min(limit, offset))
}

export default function ZoomImage({ source, onError }) {
  const ref = useRef(null)
  useLayoutEffect(() => {
    const image = ref.current, stage = image.parentElement
    let scale = 1, x = 0, y = 0

    function paint() {
      x = keepVisible(x, image.offsetWidth * scale, stage.clientWidth)
      y = keepVisible(y, image.offsetHeight * scale, stage.clientHeight)
      image.style.transform = `translate(${x}px, ${y}px) scale(${scale})`
    }

    function zoom(event) {
      event.preventDefault()
      event.stopPropagation()
      const unit = event.deltaMode === 1 ? 16 : event.deltaMode === 2 ? 240 : 1
      const next = Math.max(0.2, Math.min(16, scale * Math.exp(-event.deltaY * unit / 500)))
      if (next === scale) return
      // The untransformed image and the stage share a center. Keep the pointer's image point fixed.
      const rect = stage.getBoundingClientRect()
      const px = event.clientX - rect.left - rect.width / 2
      const py = event.clientY - rect.top - rect.height / 2
      x = px + (x - px) * next / scale
      y = py + (y - py) * next / scale
      scale = next
      paint()
    }

    image.ondblclick = () => {
      scale = 1
      x = y = 0
      paint()
    }
    image.onpointerdown = event => {
      if (event.button !== 0 || !event.isPrimary) return
      let lastX = event.clientX, lastY = event.clientY
      image.setPointerCapture(event.pointerId)
      image.style.cursor = 'grabbing'
      image.onpointermove = move => {
        if (move.pointerId !== event.pointerId) return
        x += move.clientX - lastX
        y += move.clientY - lastY
        lastX = move.clientX
        lastY = move.clientY
        paint()
      }
      image.onlostpointercapture = lost => {
        if (lost.pointerId !== event.pointerId) return
        image.onpointermove = image.onlostpointercapture = null
        image.style.cursor = ''
      }
    }

    const observer = new ResizeObserver(paint)
    observer.observe(stage)
    observer.observe(image)
    stage.addEventListener('wheel', zoom, { passive: false })
    return () => {
      observer.disconnect()
      stage.removeEventListener('wheel', zoom)
      image.ondblclick = image.onpointerdown = image.onpointermove = image.onlostpointercapture = null
    }
  }, [])

  return <img ref={ref} className="oc-image-lightbox-image" src={source} alt="图片附件大图"
    draggable={false} onClick={event => event.stopPropagation()} onError={onError}/>
}
