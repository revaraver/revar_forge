const $ = id => document.getElementById(id)
const kinds = { source: '来源', pitfall: '避坑', recipe: '做法', style: '风格' }
const modes = { explore: '探索', clone: '拆解', reuse: '复用' }
const titles = ['需求','节奏','连续性','分镜','试拍','制作','审片','交付']
const date = value => new Date(value).toLocaleString('zh-CN', { dateStyle: 'short', timeStyle: 'short' })
let current = 'S0', offset = 0, lookupVersion = 0, stageVersion = 0
function element(tag, text) {
  const item = document.createElement(tag)
  item.textContent = text
  return item
}
function status(message, error = false) {
  $('status').textContent = message
  $('status').dataset.error = error
}
async function run(action) {
  status('')
  try { await action() } catch (error) { status(error.message, true) }
}
async function api(route, data) {
  const res = await fetch('/api/' + route, data && {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(data)
  })
  const result = await res.json()
  if (!res.ok) throw Error(result.error)
  return result
}
async function showStage(id) {
  const seq = ++stageVersion
  const session_id = $('sessions').value
  $('goal').textContent = $('direction').textContent = $('task').textContent = ''
  $('planId').textContent = session_id
  const plan = await api('stage?' + new URLSearchParams({ session_id, stage_id: id }))
  if (seq !== stageVersion) return
  current = id
  for (const button of $('steps').children) button.setAttribute('aria-pressed', String(button.value === id))
  $('goal').textContent = plan.goal
  $('direction').textContent = plan.direction
  $('task').textContent = id + '  ' + plan.task
}
async function plans(selected = $('sessions').value) {
  const data = await api('bootstrap')
  $('root').textContent = data.root
  $('sessions').replaceChildren(...data.sessions.map(p => new Option(`${modes[p.mode]} · ${date(p.created)} · ${p.goal.slice(0,60)}`, p.id)))
  if (data.sessions.some(p => p.id === selected)) $('sessions').value = selected
  $('plan').hidden = !data.sessions.length
  $('empty').hidden = !!data.sessions.length
  if (!data.sessions.length) $('newPlan').open = true
  $('steps').replaceChildren(...Object.keys(data.stages).map((id, i) => {
    const button = element('button', titles[i])
    button.prepend(element('span', id))
    button.value = id
    button.onclick = () => run(() => showStage(id))
    return button
  }))
  if (data.sessions.length) await showStage(current)
}
async function search(start = 0) {
  const seq = ++lookupVersion
  const params = new URLSearchParams({ query: $('search').elements.query.value, offset: start })
  if ($('filter').value) params.set('category', $('filter').value)
  const { total, entries } = await api('lookup?' + params)
  if (seq !== lookupVersion) return
  offset = start
  $('total').textContent = `${total} 条`
  $('records').replaceChildren(...entries.map(item => {
    const card = element('article', '')
    card.append(element('small', `${kinds[item.category]} · ${date(item.created)}`), element('h3', item.title),
      element('p', item.content), element('code', item.id))
    return card
  }))
  if (!entries.length) $('records').textContent = '没有匹配的经验。'
  $('records').scrollTop = 0
  $('prev').disabled = !offset
  $('next').disabled = offset + entries.length >= total
  $('pager').hidden = total <= 20
}
function submit(id, route, after) {
  const form = $(id)
  form.onsubmit = event => {
    event.preventDefault()
    run(async () => {
      const button = form.querySelector('button')
      button.disabled = true
      try {
        const saved = await api(route, Object.fromEntries(new FormData(form)))
        form.reset()
        form.closest('details').open = false
        await after(saved)
      } finally { button.disabled = false }
    })
  }
}
submit('planForm', 'session/start', async plan => {
  current = plan.stage_id
  await plans(plan.session_id)
  status('已创建计划')
})
submit('entryForm', 'learn', async entry => {
  $('search').reset()
  await search()
  status('已保存经验 ' + entry.id)
})
for (const [id, label] of Object.entries(kinds)) {
  $('category').add(new Option(label, id))
  $('filter').add(new Option(label, id))
}
$('sessions').onchange = () => run(() => showStage('S0'))
$('search').onsubmit = event => { event.preventDefault(); run(() => search()) }
$('filter').onchange = () => run(() => search())
$('prev').onclick = () => run(() => search(offset - 20))
$('next').onclick = () => run(() => search(offset + 20))
$('refresh').onclick = () => run(() => Promise.all([plans(), search()]))
$('refresh').click()
