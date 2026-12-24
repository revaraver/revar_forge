import React, { useEffect, useRef, useState } from 'react'
import { ArrowLeftRight, Check, Download, ShieldCheck, Upload } from 'lucide-react'
import { labels } from './ScopeChanges.jsx'
import './profile-share.css'

const kinds = {
  instructions: '提示词', compaction: '压缩策略', task: '子代理偏好', agent: '子代理定义', extension: '扩展', skill: '技能',
}

const nativeLabels = {
  asyncEnabled: '异步压缩', supersedeReads: '替换旧读取结果', dropUseless: '丢弃无用内容', summaryMaxTokens: '摘要 Token 上限',
  reserveTokens: '预留 Token 数', idleThresholdTokens: '空闲压缩 Token 阈值', idleTimeoutSeconds: '空闲超时（秒）',
  handoffTimeoutSeconds: '移交超时（秒）', spotlightTargetTokens: 'Spotlight 目标 Token 数', methodOrder: '压缩方式顺序',
  eager: '提前启动', autoParallel: '自动并行', batch: '批处理', steps: '步骤', structured: '结构化输出',
  enableEffort: '启用思考强度', enableLsp: '启用语言服务', showResolvedModelBadge: '显示实际模型标签',
  maxEffort: '思考强度上限', workerThreads: '工作线程数', maxRuntimeMs: '最长运行时间（毫秒）',
  agentIdleTtlMs: '子代理空闲保留时间（毫秒）', softRequestBudget: '请求软上限', maxIdleAgents: '空闲子代理数量上限',
}

function errorText(error) {
  return error.message.replace(/^Error invoking remote method '.*?': Error: /, '')
}

function ShareItem({ item, importing, checked, disabled, change }) {
  const [open, setOpen] = useState(false)
  const { label, kind, code, conflict, files, bytes } = item
  const setting = kind === 'compaction' || kind === 'task'
  const field = setting && item.id.split('.')[2]
  const name = field && (labels[field] || nativeLabels[field])
  return <div className="os-share-item">
    <label className="os-share-option">
      <input type="checkbox" checked={checked} disabled={disabled} onChange={e => change(e.target.checked)}/>
      <span className="os-share-kind">{kinds[kind]}</span><bdi>{name ? `${label.split(' · ')[0]} · ${name}` : label}</bdi>
      {setting && <span className="os-share-value">{item.preview}</span>}
      {code && <span className="os-share-risk">可执行代码</span>}
      {importing && conflict && <span className="os-share-risk">{checked ? '将覆盖本地项' : '冲突 · 保留本地项'}</span>}
    </label>
    <details onToggle={e => setOpen(e.currentTarget.open)}>
      <summary>查看内容{files.length > 0 && ` · ${files.length} 个文件`} · {bytes.toLocaleString()} 字节</summary>
      {open && <>
        {name && <code>{label}</code>}
        {files.length > 0 && <code>{files.join('\n')}</code>}
        <pre>{item.preview}</pre>
      </>}
    </details>
  </div>
}

function ShareReview({ preview, busy, cancel, submit }) {
  const { items, warnings, token, filename } = preview
  const importing = filename !== undefined
  const [selected, setSelected] = useState(() => new Set())
  const [allowCode, setAllowCode] = useState(false)
  const [overwrite, setOverwrite] = useState(false)
  const conflicts = importing && items.some(item => item.conflict)
  const code = importing && items.some(item => item.code)
  const permitted = item => !importing || ((!item.code || allowCode) && (!item.conflict || overwrite))
  const chosen = items.filter(item => selected.has(item.id))
  const replacing = chosen.filter(item => item.conflict).length
  const installing = chosen.filter(item => item.code).length
  function change(id, checked) {
    const next = new Set(selected)
    if (checked) next.add(id)
    else next.delete(id)
    setSelected(next)
  }
  function permission(key, set, checked) {
    set(checked)
    if (!checked) setSelected(new Set(chosen.filter(item => !item[key]).map(item => item.id)))
  }
  function confirm() {
    const sections = chosen.map(item => item.id)
    submit(importing ? { action: 'import', token, sections, allowCode: allowCode && installing > 0, overwrite: overwrite && replacing > 0 }
      : { action: 'export', token, sections })
  }
  return <div className="os-share-review">
    <strong>{importing ? <>导入预览 · <bdi>{filename}</bdi></> : '导出预览'}</strong>
    {warnings.length > 0 && <div className="os-share-warnings">
      {warnings.map((warning, i) => <p key={i}>{warning}</p>)}
    </div>}
    {items.length === 0 ? <p role="status">{importing ? '包中没有可导入的内容。' : '没有可分享的个人配置。'}</p> : <>
      {importing ? <>
        <p>仅合并勾选的个人文件和全局设置。相同内容、项目和会话的覆盖项保持不变。导入前会在本机备份原件，建议重启 Forge 后新建会话使用。</p>
        {conflicts && <label className="os-share-option">
          <input type="checkbox" disabled={busy} checked={overwrite} onChange={e => permission('conflict', setOverwrite, e.target.checked)}/>
          允许覆盖勾选的冲突项
        </label>}
        {code && <label className="os-share-option os-share-risk">
          <input type="checkbox" disabled={busy} checked={allowCode} onChange={e => permission('code', setAllowCode, e.target.checked)}/>
          我信任此来源，允许安装勾选的可执行代码。代码可能读取文件或运行命令。
        </label>}
      </> : <p>请逐项展开检查，尤其是手写内容中的私人信息、路径和密钥。仅将勾选的内容写入分享包。</p>}
      <div className="os-share-tools">
        <button type="button" disabled={busy || !items.some(permitted)} onClick={() => setSelected(new Set(items.filter(permitted).map(item => item.id)))}>全选可选项</button>
        <button type="button" disabled={busy || !chosen.length} onClick={() => setSelected(new Set())}>清空选择</button>
      </div>
      <div className="os-share-items">
        {items.map(item => <ShareItem key={item.id} item={item} importing={importing} checked={selected.has(item.id)}
          disabled={busy || !permitted(item)} change={checked => change(item.id, checked)}/>)}
      </div>
    </>}
    <div className="os-actions os-share-footer">
      <span aria-live="polite">已选 {chosen.length} / {items.length} 项{importing && ` · 覆盖 ${replacing} 项`}{installing > 0 && ` · 含代码 ${installing} 项`}</span>
      <button type="button" disabled={busy} onClick={cancel}>取消</button>
      {items.length > 0 && <button type="button" className="os-share-confirm" disabled={busy || !chosen.length} onClick={confirm}>
        {importing ? <><Check/>确认导入</> : <><Download/>下载分享包</>}
      </button>}
    </div>
  </div>
}

export default function ProfileShare({ downloadJson, reload, toast }) {
  const [preview, setPreview] = useState(null)
  const [status, setStatus] = useState('')
  const [error, setError] = useState('')
  const [result, setResult] = useState(null)
  const busy = !!status
  const mounted = useRef(false)
  useEffect(() => {
    mounted.current = true
    return () => { mounted.current = false }
  }, [])
  function reset() {
    setPreview(null)
    setResult(null)
    setError('')
  }
  async function inspect(file) {
    reset()
    setStatus('正在准备预览…')
    try {
      if (file && file.size > 4 * 1024 * 1024) throw Error('分享包不能超过 4 MiB。')
      const request = file ? { action: 'previewImport', text: (await file.text()).replace(/^\uFEFF/, '') } : { action: 'previewExport' }
      const data = await window.forge.call('profileShare', request)
      setPreview({ ...data, filename: file?.name })
    } catch (e) { setError(errorText(e)) }
    finally { setStatus('') }
  }
  async function submit(request) {
    const importing = request.action === 'import'
    setStatus(importing ? '正在备份并导入…' : '正在生成分享包…')
    setError('')
    try {
      const { count, text, backupDir } = await window.forge.call('profileShare', request)
      if (importing) {
        if (mounted.current) reload()
        toast(`已导入 ${count} 项个人配置`)
      } else downloadJson('revar_forge-profile.json', text)
      setPreview(null)
      setResult({ count, importing, backupDir })
    } catch (e) {
      // Import tokens are consumed even when a changed local file prevents the write.
      if (importing) setPreview(null)
      setError(errorText(e))
    } finally { setStatus('') }
  }
  return <section className="profile-share" aria-label="配置分享与同步" aria-busy={busy}>
    <h4><ArrowLeftRight/>配置分享与同步</h4>
    <p>用 JSON 分享包在设备间手动同步。可分别选择提示词、压缩策略、子代理定义和偏好、扩展及技能。</p>
    <p className="os-share-privacy"><ShieldCheck/>排除账号凭据、对话记录和项目数据。分享前请复核文件正文，只导入可信来源的内容。</p>
    <div className="os-actions">
      <button type="button" disabled={busy} onClick={() => inspect()}><Download/>导出分享包</button>
      <label><Upload/>导入分享包<input type="file" accept="application/json,.json" disabled={busy} onChange={e => {
        const file = e.target.files[0]
        e.target.value = ''
        if (file) inspect(file)
      }}/></label>
    </div>
    {preview && <ShareReview key={preview.token} preview={preview} busy={busy} submit={submit} cancel={reset}/>}
    {status && <p role="status">{status}</p>}
    {error && <p role="alert">{error}</p>}
    {result && <div role="status" className="os-share-result">
      {result.importing ? <>已导入 {result.count} 项。建议重启 Forge 后新建会话使用。
        <p>本机备份可能含私人配置，请勿分享。恢复时请按 manifest.json 删除新增文件并还原备份原件。</p>
        <code>{result.backupDir}</code>
      </> : <>已生成含 {result.count} 项的分享包，请在目标设备上选择「导入分享包」。</>}
    </div>}
  </section>
}
