import React, { useLayoutEffect, useRef, useState } from 'react'
import { CircleHelp, ShieldCheck, X } from 'lucide-react'

// Extension forms are untrusted. Parse in an inert template, then rebuild only
// native controls and text. Never mount extension markup or its event handlers.
const tags = new Set('div p br hr span em strong b i small pre code ul ol li h1 h2 h3 h4 fieldset legend label input textarea select option optgroup'.split(' '))
const attrs = 'type name value placeholder required disabled checked selected multiple min max step minlength maxlength pattern rows'.split(' ')
function mountForm(html, container) {
  const template = document.createElement('template')
  template.innerHTML = html
  const ids = new Map()
  const safeId = name => {
    if (!ids.has(name)) ids.set(name, `forge-${crypto.randomUUID()}`)
    return ids.get(name)
  }
  function copy(parent, source) {
    for (const node of source.childNodes) {
      if (node.nodeType === Node.TEXT_NODE) { parent.append(node.data); continue }
      const tag = node.localName
      if (!tag || ['style', 'script', 'button', 'iframe', 'object', 'svg'].includes(tag)) continue
      if (!tags.has(tag)) { copy(parent, node); continue }
      if (tag === 'input' && !/^(text|email|url|tel|password|search|number|range|date|time|datetime-local|color|hidden|radio|checkbox)$/.test(node.type)) continue
      const el = document.createElement(tag)
      for (const attr of attrs) if (node.hasAttribute(attr)) el.setAttribute(attr, node.getAttribute(attr))
      if (node.id) el.id = safeId(node.id)
      if (node.htmlFor) el.htmlFor = safeId(node.htmlFor)
      if (node.label && tag === 'optgroup') el.label = node.label
      if (tag === 'option' && node.hasAttribute('label')) el.label = node.label
      copy(el, node)
      parent.append(el)
    }
  }
  container.replaceChildren()
  copy(container, template.content.querySelector('form') || template.content)
  const groups = new Map()
  for (const el of container.querySelectorAll('input[type=checkbox],input[type=radio]')) {
    if (!el.name) continue
    const key = `${el.type}/${el.name}`
    if (!groups.has(key)) groups.set(key, [])
    groups.get(key).push(el)
    // Native checkbox validation requires each marked box. OMP requires a choice in the group.
    if (el.type === 'checkbox' && el.required) { el.dataset.required = 'true'; el.required = false }
  }
  for (const controls of groups.values()) {
    if (controls.length < 2 || controls.every(el => el.matches(':disabled')) || controls.some(el => /^other$/i.test((el.labels[0]?.textContent || el.value).trim()))) continue
    const last = controls.at(-1)
    const label = document.createElement('label')
    const choice = document.createElement('input')
    choice.type = last.type
    choice.name = last.name
    const custom = document.createElement('input')
    custom.type = 'text'
    custom.placeholder = '其他，请填写'
    choice.dataset.custom = 'true'
    custom.addEventListener('input', () => { choice.checked = true; custom.setCustomValidity('') })
    label.append(choice, custom)
    const anchor = last.closest('label') || last.labels[0] || last
    anchor.after(label)
  }
}

function formValues(container) {
  const data = Object.create(null)
  const checkboxes = new Map()
  const hidden = new Map()
  for (const el of container.querySelectorAll('input,textarea,select')) {
    const { name, value, type } = el
    if (!name || el.matches(':disabled')) continue
    if (type === 'hidden') { hidden.set(name, value); continue }
    if (type === 'radio' || type === 'checkbox') {
      let answer = value
      if (el.dataset.custom && el.checked) {
        const input = el.nextElementSibling
        answer = input.value.trim()
        if (!answer) { input.focus(); throw new Error('请填写其他选项') }
      }
      if (type === 'radio') { if (el.checked) data[name] = answer; continue }
      if (!checkboxes.has(name)) checkboxes.set(name, { count: 0, values: new Set(), first: el, required: false })
      const group = checkboxes.get(name)
      if (!el.dataset.custom) group.count++
      group.required ||= !!el.dataset.required
      if (el.checked) group.values.add(answer)
      continue
    }
    if (el instanceof HTMLSelectElement) {
      const selected = Array.from(el.selectedOptions).filter(o => !o.matches(':disabled')).map(o => o.value)
      if (el.multiple && el.options.length > 1) data[name] = [...new Set(selected)]
      else if (selected.length) data[name] = selected[0]
      continue
    }
    if ((el.required && !value.trim()) || (value && el.minLength > value.length)) {
      el.focus(); throw new Error(el.required && !value.trim() ? '请填写必填项' : `请至少填写 ${el.minLength} 个字符`)
    }
    if (type === 'number' || type === 'range') {
      if (value) data[name] = el.valueAsNumber
    } else data[name] = value
  }
  for (const [name, group] of checkboxes) {
    if (group.required && !group.values.size) { group.first.focus(); throw new Error('请至少选择一项') }
    if (group.count > 1) data[name] = [...group.values]
    else if (group.values.size) data[name] = [...group.values][0]
  }
  for (const [name, value] of hidden) if (!(name in data)) data[name] = value
  return data
}

function Questions({ questions }) {
  return questions.map((q, i) => <fieldset key={q.id}>
    <legend>{q.header && <small>{q.header} · </small>}{q.question}</legend>
    {q.options.map((option, j) => <label key={j}>
      <input type={q.multi ? 'checkbox' : 'radio'} name={`q${i}`} value={option.label} onChange={e => {
        if (!q.multi) e.target.form.elements.namedItem(`t${i}`).value = ''
      }} />
      <span>{option.label}{q.recommended === j && <small> · 推荐</small>}
        {option.description && <small>{option.description}</small>}{option.preview && <pre>{option.preview}</pre>}
      </span>
    </label>)}
    <input type="text" name={`t${i}`} placeholder="其他，请填写" onChange={e => {
      if (!q.multi && e.target.value) for (const input of e.target.parentElement.querySelectorAll('[type=radio]')) input.checked = false
    }}/>
  </fieldset>)
}

export default function ChatDialog({ request: r, count, respond, toast }) {
  const host = useRef(null)
  const fileRemoval = r.method === 'confirm' && r.title === 'revar_forge 文件保护' &&
    /(?:^|\n)将删除或移动文件(?:\n|$)/.test(r.message)
  const [sending, setSending] = useState(false)
  const [error, setError] = useState('')
  useLayoutEffect(() => {
    if (r.method === 'form') mountForm(r.html, host.current)
    const options = host.current.querySelectorAll('.oc-choice')
    const focus = options[r.initialIndex || 0] || host.current.querySelector('input:not([type=hidden]),textarea,select')
    if (!r.approval) focus?.focus({ preventScroll: true })
  }, [r])
  async function answer(payload) {
    if (sending) return
    setSending(true)
    try { await respond(r.id, payload) }
    catch (e) { toast(e.message); setSending(false) }
  }
  function submit(e) {
    e.preventDefault()
    const form = e.currentTarget
    try {
      if (r.method === 'form') return answer({ data: formValues(host.current) })
      if (r.method === 'ask') {
        const values = new FormData(form)
        const answers = r.questions.map(({id, multi}, i) => {
          const selectedOptions = values.getAll(`q${i}`)
          const customInput = values.get(`t${i}`).trim()
          if (!multi && !customInput && !selectedOptions.length) throw new Error(`请回答第 ${i + 1} 个问题`)
          return { id, selectedOptions, customInput }
        })
        return answer({ answers })
      }
      if (r.method === 'confirm') return answer({ confirmed: true })
      if (r.method !== 'select') return answer({ value: form.elements.namedItem('response').value })
    } catch (err) { setError(err.message) }
  }
  return <form className="oc-dialog" onSubmit={submit} onInput={() => setError('')} onKeyDown={e => {
    if (e.key === 'Escape') { e.stopPropagation(); answer({ cancelled: true }) }
  }}>
    <header>{r.approval || r.method === 'confirm' ? <ShieldCheck/> : <CircleHelp/>}
      {r.approval ? '请求授权' : '需要你的回复'}{count > 1 && ` · ${count} 项`}
      <button type="button" className="icon" title="取消" onClick={() => answer({ cancelled: true })}><X/></button>
    </header>
    <div className="oc-dialog-body">
      {r.title && <strong>{r.title}</strong>}{r.message && <p>{r.message}</p>}
      <div ref={host}>
        {r.method === 'select' && r.options.map((value, i) => <button type="button" key={i} className="oc-choice" disabled={sending} onClick={() => answer({ value })}>
          {r.selectionMarker && i < (r.markableCount ?? r.options.length) && <input type={r.selectionMarker} checked={r.checkedIndices?.includes(i) || false} readOnly tabIndex={-1}/>}
          <span>{value}{r.optionDetails?.[i]?.description && <small>{r.optionDetails[i].description}</small>}</span>
        </button>)}
        {r.method === 'ask' && <Questions questions={r.questions}/>}
        {r.method === 'input' && <input type={r.secret ? 'password' : 'text'} name="response" placeholder={r.placeholder} autoComplete="off"/>}
        {r.method === 'editor' && <textarea name="response" rows={5} defaultValue={r.prefill || r.initialText || ''}/>}
      </div>
    </div>
    <footer>{error && <span className="oc-error">{error}</span>}
      <button type="button" disabled={sending} onClick={() => answer(r.method === 'confirm' ? { confirmed: false } : { cancelled: true })}>{r.method === 'confirm' ? '拒绝' : '取消'}</button>
      {r.method !== 'select' && <button autoFocus={fileRemoval} className="primary" disabled={sending}>{r.method === 'confirm' ? '确认' : '提交'}</button>}
    </footer>
  </form>
}
