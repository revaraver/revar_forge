import React, { useState } from 'react'
import { Check, CircleAlert, Copy } from 'lucide-react'

export default function CopyButton({ text, getText, label }) {
  const [done, setDone] = useState(false)
  const [error, setError] = useState('')
  async function copy(event) {
    if (label) {
      event.preventDefault()
      event.stopPropagation()
    }
    setError('')
    try {
      await navigator.clipboard.writeText(getText ? getText() : text)
      setDone(true)
      setTimeout(() => setDone(false), 1400)
    } catch (e) { setError(e.message) }
  }
  return <button type="button" className="icon" aria-label={label} title={error || (done ? '已复制' : label || '复制')} onClick={copy}>
    {error ? <CircleAlert/> : done ? <Check/> : <Copy/>}
  </button>
}
