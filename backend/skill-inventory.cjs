'use strict'

const path = require('node:path')
const audioTopic = /语音识别|转写|转录|听写|文字稿|提取.{0,10}(?:字幕|歌词|干声)|人声分离|whisper|demucs|transcrib|transcription|speech.to.text/i

// A model mention or an audio-related name alone doesn't establish that the
// skill transcribes speech. Prefer a dedicated skill over a broader workflow.
function transcriptionRank(skill, listedDescription) {
  const description = skill.description?.trim() || listedDescription
  const speechToText = /语音(?:识别|转文字)|\bspeech[ -](?:recognition|to[ -]text)\b/i.test(description)
  if (!speechToText && !(/转写|转录|听写|\b(?:transcrib(?:e|es|ing)|transcription)\b/i.test(description) &&
    /语音|录音|音频|视频|人声|\b(?:audio|video|speech|voice|recordings?|whisper)\b/i.test(description))) return 0
  return /(?:^|[-_.])(?:asr|stt|transcrib(?:e|er)|transcription|speech[-_.]to[-_.]text)(?:$|[-_.])|语音识别|转写/i.test(skill.name) ? 2 : 1
}

// The worker may have project skills, plugin skills and allowlists. A scan of
// PI_CODING_AGENT_DIR neither represents those nor follows reloads.
function inventory(ctx, name, prompt = ctx?.getSystemPrompt?.()) {
  const runtime = ctx?.skills
  const requested = name?.trim() || undefined
  const agent = process.env.PI_CODING_AGENT_DIR
  const profileSkills = agent && path.isAbsolute(agent) ? path.join(agent, 'skills') : undefined
  if (!Array.isArray(runtime)) return { status: { state: 'unknown', requested, profileSkills, loaded: null,
    note: '引擎未提供当前会话技能列表，加载情况未知。请按名称读取 skill://<name>，不要推断未安装。' } }
  const text = Array.isArray(prompt) ? prompt.join('\n') : prompt
  const listed = new Map()
  if (typeof text === 'string') {
    for (const [, body] of text.matchAll(/<skills>([\s\S]*?)<\/skills>/g)) {
      for (const [, key, description] of body.matchAll(/^[ \t]*-[ \t]+([^\s:]+):((?:[^\n]|\n(?![ \t]*-[ \t]+))*)/gm)) {
        listed.set(key, description)
      }
    }
  }
  const skills = []
  let asr, bestRank = 0
  for (const skill of runtime) {
    const inPrompt = typeof text === 'string' ? listed.has(skill.name) : null
    // Do not re-publish manual/hidden skills or restore a suppressed prompt.
    if (requested ? requested !== skill.name : skill.hide || !inPrompt) continue
    skills.push({ name: skill.name, inPrompt, ...(requested ? { source: skill.source, filePath: skill.filePath } : {}) })
    if (!requested && bestRank < 2) {
      const rank = transcriptionRank(skill, listed.get(skill.name))
      if (rank > bestRank) {
        asr = skill
        bestRank = rank
      }
    }
  }
  const status = { state: 'known', profileSkills, requested, loaded: requested ? skills.length > 0 : undefined,
    totalLoaded: runtime.length, skills,
    note: requested ? '仅核对当前会话加载情况和系统提示词清单。未加载不代表磁盘未安装。' :
      '仅列出已加载且在系统提示词中公开的名称。手动或未列出的技能可按准确名称核对。' }
  return { status, asr }
}

function skillStatus(ctx, name, prompt) {
  return inventory(ctx, name, prompt).status
}

function skillRuntimeGuide() {
  return '匹配技能先用 read 读取 skill://<name>。核实可用性用 forge_skill_status（若可用）。文件搜索空结果、被拒或管道成功均不能证明技能不存在。区分未列出、未加载、读取失败和未安装。'
}

function skillSearch(event) {
  const { toolName, input = {} } = event
  const query = toolName === 'bash' ? input.command : ['find', 'glob', 'grep'].includes(toolName) ?
    [input.path, input.pattern, input.glob].join(' ') : ''
  if (!query || !/skill\.md|[\\/]skills?\b|\bskills?\b|技能/i.test(query)) return false
  return toolName !== 'bash' || /(?:^|[\s;|&"'])(?:find|fd|rg|grep|ls|dir|Get-ChildItem|gci)(?:\.exe)?\s/i.test(query)
}

// A successful final pipeline or script status says nothing about the search
// itself. Native trace spans are byte offsets relative to each shell unit.
function failedSearch(trace) {
  if (!Array.isArray(trace?.units) || typeof trace.script !== 'string') return ''
  const script = Buffer.from(trace.script)
  for (const unit of trace.units) {
    for (const n of unit.nodes || []) {
      if (n.k !== 'simple' || n.state !== 'fail' || !Number.isInteger(n.st)) continue
      const cmd = script.toString('utf8', unit.at + n.lo, unit.at + n.hi)
      const name = /^(find|fd|rg|grep|ls|dir)\s/i.exec(cmd)?.[1]
      if (name && skillSearch({ toolName: 'bash', input: { command: cmd } })) {
        return `${name} 实际退出码 ${n.st}，整段命令的返回值不能代替该结果。`
      }
    }
  }
  return ''
}

function searchNote(event, ctx) {
  if (!skillSearch(event)) return
  const { status, asr } = inventory(ctx)
  const command = event.input?.command || ''
  const root = /\bfind\s+['"]?(?:[a-z]:)?[\\/]['"]?\s/i.test(command)
  const caveat = root ? 'OMP 内置 find 拒绝递归搜索盘符根目录。' : ''
  const pipe = failedSearch(event.details?.trace) || (/2>\s*\/dev\/null|\|\s*head\b/i.test(command) ? '重定向或管道会掩盖搜索错误。' : '')
  const names = status.skills?.map(s => s.name) || []
  const facts = names.length ? `当前会话已加载并列出 ${names.slice(0, 40).join('、')}${names.length > 40 ? '等' : ''}。` : status.note
  const hint = asr && audioTopic.test(command + event.input?.i) ? `选用本地转写前先 read skill://${asr.name}。` : ''
  return { additionalContext: `Forge 技能核对：${caveat}${pipe}本次文件搜索${event.isError ? '失败，' : ''}不能证明技能不存在。${facts}${hint}` }
}

// Recognize direct invocations, including commands inside a PowerShell script.
// Listing software, searching source text and checking --help remain read-only.
function runsAsr(command) {
  return /(?:^|[;|&\n]|-Command\s+['"]|\b(?:python(?:\.exe)?|py)\s+-m\s+)\s*(?:["']?(?:[a-z]:[\\/]|\.\.?[\\/])[^;|&\n"']*[\\/])?(?:whisper|faster-whisper|demucs)(?:\.exe)?["']?\s+(?!\s*(?:--help|--version|-h)(?:\s|[;|&'"\n]|$))\S/i.test(command)
}

// Preserve the provider's words. Append an attributed check only to a direct
// negative claim that a public, loaded skill contradicts. Never replay a turn.
function checkClaim(message, ctx) {
  const blocks = message.content
  if (!Array.isArray(blocks)) return
  const index = blocks.findLastIndex(c => c.type === 'text' && !c.hidden && !c.redacted && c.display !== false)
  if (index < 0) return
  const text = blocks[index].text
  if (!text || !/技能|\bskills?\b/i.test(text)) return
  const clauses = text.replace(/```[\s\S]*?```/g, '').split(/[。！；\n]/)
  for (const clause of clauses) {
    const match = /^\s*(?:本地|当前(?:会话)?|本机|这里|我)?(?:没有|没|未)(?:找到|发现|加载|安装|看到)?\s*(?:任何|可用的?|匹配的?|专门的?)?\s*([^，,。？！?：“”]{0,50}?)\s*(?:skills?\b|技能)/i.exec(clause)
    if (!match || /[?？]/.test(clause) || !/^\s*(?:包)?\s*(?:$|[，,.！!])/.test(clause.slice(match[0].length))) continue
    const { status, asr } = inventory(ctx)
    const names = status.skills?.map(s => s.name) || []
    const topic = match[1].replace(/[`*]/g, '').trim()
    const target = !names.includes(topic) && audioTopic.test(topic) ? asr?.name : topic
    if (!names.length || (topic && !names.includes(target))) continue
    const fact = target ? `当前会话已加载 \`skill://${target}\`。` : `当前会话有 ${names.length} 个已加载且公开列出的技能。`
    const content = blocks.slice()
    content[index] = { ...blocks[index], text: `${text}\n\n> **Forge 技能核对**　${fact}文件搜索未命中不能证明技能不存在。` }
    return { content }
  }
}

function registerSkillChecks(pi) {
  let readSkill
  pi.on('assistant_message', ({ message }, ctx) => checkClaim(message, ctx))
  pi.on('before_agent_start', ({ prompt, systemPrompt }, ctx) => {
    readSkill = undefined
    if (!audioTopic.test(prompt)) return
    const { asr } = inventory(ctx, undefined, systemPrompt)
    if (!asr) return
    return { message: { customType: 'forge-skill-match', display: false,
      content: `音视频处理按用户指定的方式执行。未指定时，结合任务、隐私和当前模型能力选择原生理解或本地处理。仅在选用本地转写或人声分离时，先 read skill://${asr.name}，核对本机模型。` } }
  })
  pi.on('tool_result', (event, ctx) => {
    if (event.toolName === 'read' && !event.isError && event.content?.some(c => c.type === 'text' && c.text?.trim())) {
      const { asr } = inventory(ctx)
      const target = event.input?.path
      if (asr?.filePath && (target === `skill://${asr.name}` || target === `skill://${asr.name}/SKILL.md` || target === asr.filePath)) {
        readSkill = { name: asr.name, filePath: asr.filePath }
      }
    }
    return searchNote(event, ctx)
  })
  pi.on('tool_call', (event, ctx) => {
    if (event.toolName !== 'bash' || !runsAsr(event.input?.command)) return
    const { asr } = inventory(ctx)
    if (!asr || (readSkill?.name === asr.name && readSkill.filePath === asr.filePath)) return
    return { block: true,
      reason: `Forge 已暂停这次调用。当前会话已加载 ${asr.name}，先 read skill://${asr.name}，再按本机模型和用户要求执行。` }
  })
}

module.exports = { registerSkillChecks, skillRuntimeGuide, skillStatus, searchNote, runsAsr, checkClaim }
