import React,{useEffect,useState} from 'react'
import {ChevronDown,ChevronRight,Database as DatabaseIcon,FolderOpen,RefreshCw,ShieldCheck,Trash2} from 'lucide-react'
import {confirmAction} from './confirmAction.js'
import './storage-settings.css'

const {call,on}=window.forge
const categories=[['mainBytes','主会话'],['childBytes','子代理'],['logBytes','工具日志'],['blobBytes','附件'],['otherBytes','其他']]
const cleanLabel='清理所选缓存'
const total=items=>items.reduce((n,item)=>n+item.bytes,0)
const canClean=item=>!item.blocked&&item.token&&item.files>0

export function storageSize(bytes){
  const unit=bytes>=2**30?3:bytes>=2**20?2:bytes>=1024?1:0
  return `${+(bytes/1024**unit).toFixed(2)} ${['B','KiB','MiB','GiB'][unit]}`
}

function FoldList({items,name,limit=5,children}){
  const [expanded,expand]=useState(false)
  const long=items.length>limit
  return <>{(long&&!expanded?items.slice(0,limit):items).map(children)}
    {long&&<button className="st-more" aria-expanded={expanded} onClick={()=>expand(!expanded)}>
      <ChevronDown/>{expanded?'收起':`展开全部${name}（${items.length}）`}
    </button>}
  </>
}

function Directory({item,type,reveal,totalBytes,children}){
  const {id,label,bytes,files,path,note,blocked}=item
  return <div className="st-directory" title={path}>
    {children}
    <div className="st-copy"><strong>{label}</strong>
      {note&&<p>{note}</p>}{blocked&&<p className="st-blocked">{blocked}</p>}
      {totalBytes>0&&<div className="st-track"><i style={{width:`${bytes/totalBytes*100}%`}}/></div>}
    </div>
    <div className="st-count">{storageSize(bytes)}<p>{files.toLocaleString()} 个文件</p></div>
    <button className="icon" aria-label={`打开位置：${label}`} title={path} onClick={()=>reveal(type,id)}><FolderOpen/></button>
  </div>
}

function WorkingCopies({items,status}){
  const {mode,primary,error,nativeClients,pending}=status
  let note
  if(mode!=='sqlite'||!primary||error)note='主库未就绪或同步异常，暂时无法判断能否回收。'
  else if(nativeClients>0)note='原生模式连接期间保留工作副本和共享附件。'
  else if(pending>0)note='正在同步，完成后由后台检查工作副本。'
  else note='退出后保留近期工作副本，方便下次直接续聊。后台在确认无占用且归档校验通过后回收闲置副本。'
  return <section aria-label="当前工作副本">
    <div className="st-heading"><h3>当前工作副本 · {items.length} 项</h3>
      <span>待同步 {pending??'—'} 项 · {error?'存在同步错误':'无同步错误'}</span>
    </div>
    <p>{note}</p>
    {items.length?<>
      <p>已展开的工作副本共 {storageSize(total(items))}，不含共享附件。</p>
      <FoldList items={items} name="工作副本">{item=>
        <div className="st-directory st-copy-row" key={item.id} title={`${item.title||'未命名对话'}\n${item.id}`}>
          <div className="st-copy"><strong>{item.title||'未命名对话'}</strong>
            <p>{item.busy==null?'未见桌面进程，待后台核验':item.busy?'运行中':'空闲进程保留'}</p>
          </div>
          <div className="st-count">{storageSize(item.bytes)}<p>{item.files.toLocaleString()} 个文件</p></div>
        </div>
      }</FoldList>
    </>:<p>当前没有已展开的工作副本。</p>}
  </section>
}

function Breakdown({item}){
  return <dl className="st-metrics">{categories.map(([key,label])=><div key={key}><dt>{label}</dt><dd>{storageSize(item[key])}</dd></div>)}</dl>
}

function ChatUsage({item,rank}){
  const [open,toggle]=useState(false)
  const title=item.title||'未命名对话'
  return <div className="st-chat">
    <button aria-expanded={open} title={`${title}\n${item.id}`} onClick={()=>toggle(!open)}>
      <ChevronRight/><span>{rank}</span><strong>{title}</strong>原始 {storageSize(item.rawBytes)}{item.packedBytes!=null&&` · 压缩块 ${storageSize(item.packedBytes)}`}
    </button>
    {open&&<div className="st-detail"><p>{item.files.toLocaleString()} 个文件 · <code>{item.id}</code></p>
      {item.packedBytes!=null&&<p>独占压缩块 {storageSize(item.packedBytes-item.sharedBytes)} · 与其他对话共享 {storageSize(item.sharedBytes)}</p>}
      <Breakdown item={item}/></div>}
  </div>
}

const Database=React.memo(function Database({db}){
  const overhead=db.databaseBytes-db.rawBytes
  return <>
    <p>{db.chats.toLocaleString()} 个对话 · {db.journals.toLocaleString()} 个会话日志 · {db.events.toLocaleString()} 条事件 · {db.files.toLocaleString()} 个文件</p>
    <dl className="st-metrics st-db">
      <div><dt>数据库</dt><dd>{storageSize(db.databaseBytes)}</dd></div>
      <div><dt>归档原始大小</dt><dd>{storageSize(db.rawBytes)}</dd></div>
      <div><dt>去重压缩数据块</dt><dd>{storageSize(db.compressedBytes)}</dd></div>
      {overhead>0?<div><dt>额外开销</dt><dd>{storageSize(overhead)}</dd></div>:
        <div><dt>节省率</dt><dd>{db.rawBytes?`${(-100*overhead/db.rawBytes).toFixed(1)}%`:'—'}</dd></div>}
    </dl>
    <p>{overhead>0?'数据库大小超出归档原始大小。小库中索引和表结构的固定开销占比较高。':'节省率按数据库大小（含索引）与归档原始大小计算。'}</p>
    <p>库内可复用 {storageSize(db.reusableBytes)} · WAL 日志 {storageSize(db.walBytes)} · 变更记录 {storageSize(db.changesBytes)}</p>
    <h3>对话占用排行</h3>
    <p>按原始大小排序。压缩块已在单条对话内去重，含跨对话共享的部分，不含索引和临时工作副本。下方按原始大小分类，工具日志统计 local 下的 .log 文件，附件统计共享和会话内的 blobs。</p>
    <Breakdown item={db}/>
    {db.largest.length?<FoldList items={db.largest} name="对话">{(item,i)=><ChatUsage key={item.id} item={item} rank={i+1}/>}</FoldList>:<p>暂无已归档对话。</p>}
  </>
})

function optimizationReport({beforeBytes,afterBytes,reclaimedBytes,repackedBlocks,sharedBytes}){
  const change=afterBytes>beforeBytes?`增加 ${storageSize(afterBytes-beforeBytes)}`:reclaimedBytes?`释放 ${storageSize(reclaimedBytes)}`:'占用不变'
  return `优化完成。主库和 WAL 合计 ${storageSize(beforeBytes)} → ${storageSize(afterBytes)}，${change}。重组 ${repackedBlocks.toLocaleString()} 个数据块，合并重复数据节省 ${storageSize(sharedBytes)}。`
}

const unsupportedOperation=/未知操作|上一版后台|无效的桌面操作|不支持.*(?:searchIndex|optimizeConversationStorage)|不支持的 revar_forge 操作|unknown (method|operation|action)|unsupported|no handler registered/i
const indexPhases={idle:'未建立',running:'建立中',ready:'已就绪',partial:'部分完成',error:'建立失败',cancelled:'已取消'}
const indexUnavailable='当前后台不支持搜索索引。请在任务空闲后，到「运行状态」选择「完整重启」。'
function indexError(error,pretty){
  const text=pretty(error)
  return unsupportedOperation.test(text)?indexUnavailable:text
}

function IndexSource({item,label,pretty,refresh}){
  const [busy,wait]=useState(''),[error,fail]=useState('')
  const {source,phase,enabled,total,done,failed,messages,bytes,updated}=item
  const external=source!=='omp',running=phase==='running'
  const segments=source==='hermes'&&item.segments
  const missing=segments&&segments.total-segments.indexed
  const coverageWarning=phase==='ready'&&(missing>0||segments?.partial>0)
  const critical=!!error||phase==='error'
  const retryable=!critical&&!running&&(failed>0||missing>0||(!external&&phase==='partial'))
  const buildLabel=phase==='error'||failed?'重试':external&&phase==='idle'?'建立索引':'补齐'
  async function act(action){
    wait(action);fail('')
    try{
      if(action==='clear'&&!await confirmAction('清理索引',`清理 ${label} 的搜索索引？`,
        '仅删除 Forge 为此来源生成的正文索引，并停止自动维护。原对话和附件会保留。重新建立后可再次搜索正文。'))return
      await call('searchIndex',{action,source})
      refresh()
    }catch(e){fail(indexError(e,pretty))}
    finally{wait('')}
  }
  const button=(action,text)=><button className="minor" data-action={action} disabled={!!busy} onClick={()=>act(action)}>
    {busy===action?<RefreshCw className="spin"/>:action==='clear'&&<Trash2/>}{text}
  </button>
  return <div className="st-index-source" role="group" aria-label={label} data-source={source} data-phase={phase} data-retryable={retryable||undefined} aria-busy={running||!!busy}>
    <div className="st-copy">
      <strong>{label}</strong><span className="st-index-phase" title={updated?`更新于 ${new Date(updated).toLocaleString()}`:undefined}>{coverageWarning?'索引可用':indexPhases[phase]}</span>
      {enabled&&<span> · 自动维护</span>}
      <p>{done.toLocaleString()} / {total.toLocaleString()} 个对话 · {messages.toLocaleString()} 条消息 · {storageSize(bytes)}
        {failed>0&&<span className="st-index-warning"> · {failed.toLocaleString()} 个失败</span>}
      </p>
      {segments&&<p className="st-index-segments">
        <span>历史段已收录 {segments.indexed.toLocaleString()} / {segments.total.toLocaleString()}</span>
        {segments.partial>0&&<span>其中 {segments.partial.toLocaleString()} 段可能不完整</span>}
        {missing>0&&<span className="st-index-warning">{missing.toLocaleString()} 段未收录</span>}
        <span>同一对话压缩后可分为多个历史段。</span>
      </p>}
      {running&&<progress aria-label={`${label} 索引进度`} max={total||1} value={total?done:undefined}/>}
    </div>
    <div className="pf-process-actions">
      {running?external&&button('cancel','取消'):<>
        {button('build',buildLabel)}
        {(!external||phase!=='idle')&&button('rebuild','重建')}
        {external&&(enabled||messages>0||bytes>0)&&button('clear','清理索引')}
      </>}
    </div>
    {(error||item.error)&&<p role={critical?'alert':'status'}>{error||item.error}</p>}
  </div>
}

function SearchIndexSettings({visibleSources,pretty}){
  const [sources,setSources]=useState(null),[error,fail]=useState('')
  const [request,refresh]=React.useReducer(n=>n+1,0)
  useEffect(()=>{
    let active=true,reading=false,dirty=false,timer
    async function load(){
      reading=true;dirty=false
      try{
        const result=await call('searchIndex',{action:'status'})
        if(!active)return
        if(!result?.sources)throw Error(indexUnavailable)
        setSources(result.sources);fail('')
      }catch(e){if(active)fail(indexError(e,pretty))}
      finally{
        reading=false
        if(active&&dirty)schedule()
      }
    }
    function schedule(){
      if(reading){dirty=true;return}
      if(!timer)timer=setTimeout(()=>{timer=null;load()},200)
    }
    const off=on(e=>{if(e.type==='searchIndex')schedule()})
    load()
    return ()=>{active=false;clearTimeout(timer);off()}
  },[request,pretty])
  return <section aria-label="搜索索引" className="st-index">
    <div className="st-heading"><h3>搜索索引</h3>
      <button className="icon" aria-label="刷新搜索索引状态" title="刷新搜索索引状态" onClick={refresh}><RefreshCw/></button>
    </div>
    <p>无需先归档。你可以搜索用户和助手的可见正文，也可以让 AI 帮你搜索。索引未完成时，正文结果可能不全。</p>
    <p>Forge 随写入自动维护，旧对话可手动补齐。外部来源只读，建立索引后才会自动维护。</p>
    {error?<p role="alert">{error} <button className="st-more" onClick={refresh}>重试</button></p>:
      !sources?<p role="status">正在读取索引状态…</p>:visibleSources.map(([key,label])=>{
        const item=sources.find(row=>row.source===key)
        return item?<IndexSource key={key} {...{item,label,pretty,refresh}}/>:<p key={key} role="alert">{label} 的索引状态不可用。</p>
      })}
  </section>
}

export default function StorageSettings({StorageRow,pretty,toast,visibleSources}){
  const [data,setData]=useState(null),[busy,wait]=useState('scan'),[error,fail]=useState('')
  const [selected,select]=useState([]),[notice,report]=useState(null),[check,setCheck]=useState(null)
  function message(e){
    const text=pretty(e)
    return /未知操作|上一版后台|不支持的 revar_forge 操作|unknown (method|operation|action)|no handler registered/i.test(text)?
      '当前桌面端不支持存储管理。请在「运行状态」或托盘中选择「重启桌面端」，后台任务和终端会保留。':text
  }
  async function scan(result=null){
    wait('scan');fail('');select([]);report(result);setCheck(null)
    try{setData(await call('storageScan'))}
    catch(e){setData(null);fail(message(e))}
    finally{wait('')}
  }
  useEffect(()=>{scan()},[])
  async function reveal(type,id){
    try{await call('storageReveal',{type,id})}catch(e){toast(message(e))}
  }
  async function inspect(){
    wait('check');setCheck(null)
    try{setCheck(await call('storageCheck'))}
    catch(e){setCheck({ok:false,issues:[message(e)]})}
    finally{wait('')}
  }
  async function optimize(){
    wait('optimize');report(null);setCheck(null)
    try{
      const result=await call('optimizeConversationStorage')
      await scan({optimization:true,text:optimizationReport(result)})
    }catch(e){
      const text=pretty(e)
      const reason=unsupportedOperation.test(text)?'当前后台不支持优化对话数据库。请等待任务和终端结束后，在「运行状态」选择「完整重启」。':text
      await scan({optimization:true,error:true,text:`优化失败。${reason}`})
    }
  }
  const caches=data?.caches.filter(canClean)||[]
  const chosen=caches.filter(item=>selected.includes(item.id))
  const estimate=storageSize(total(chosen))
  async function clean(){
    const detail=chosen.map(item=>`${item.label} · ${storageSize(item.bytes)}`).join('\n')
    wait('clean');report(null)
    try{
      const yes=await confirmAction(cleanLabel,`清理 ${chosen.length} 项缓存，预计释放 ${estimate}？`,
        `${detail}\n\n仅删除所选缓存文件，清理后无法撤销。对话、附件和历史备份会保留。`)
      if(!yes){wait('');return}
      const items=chosen.map(({id,token})=>({id,token}))
      const {removedBytes,removedFiles,skipped}=await call('storageClean',{items})
      await scan({text:`已清理 ${removedFiles.toLocaleString()} 个文件，释放 ${storageSize(removedBytes)}${skipped?`，跳过 ${skipped} 项`:''}。`})
    }catch(e){await scan({error:true,text:`清理失败。${message(e)}`})}
  }
  return <div className="pf-storage">
    <div className="st-heading">
      <div className="st-copy"><strong>{data?`目录占用 ${storageSize(data.totalBytes)}`:'数据目录'}</strong>
        {data&&<p className="st-root" title={data.root}>{data.root}</p>}
      </div>
      <button className="minor" disabled={!!busy} onClick={()=>scan()}><RefreshCw className={busy==='scan'?'spin':''}/>重新扫描</button>
    </div>
    {busy==='scan'&&<p role="status">正在扫描数据目录和数据库…</p>}
    {error&&<p role="alert">扫描失败。{error}</p>}
    {notice&&!notice.optimization&&<p role={notice.error?'alert':'status'} className="st-result">{notice.text}</p>}
    {data&&<>
      {data.skipped>0&&<p role="alert">扫描跳过了 {data.skipped} 项，统计仅包含已读取的内容。</p>}
      <dl className="st-metrics st-overview">
        <div><dt>可清缓存</dt><dd>{storageSize(total(caches))}</dd></div>
        <div><dt>历史备份</dt><dd>{storageSize(total(data.backups))}</dd></div>
        <div><dt>磁盘可用</dt><dd>{data.freeBytes==null?'—':storageSize(data.freeBytes)}</dd></div>
      </dl>
    </>}
    <section className="st-optimize" aria-label="对话数据库">
      <div className="st-heading"><h3>对话数据库</h3>
        <button className="primary" disabled={!!busy} onClick={optimize}>
          {busy==='optimize'?<RefreshCw className="spin"/>:<DatabaseIcon/>}优化对话数据库
        </button>
      </div>
      <p>无损合并重复数据并回收空闲空间，保留全部对话、工具结果、备忘和文件。</p>
      <p>请在任务空闲时操作。数据盘需额外预留数据库文件大小两倍的临时空间{data?.db&&`（约 ${storageSize(data.db.databaseBytes*2)}）`}。</p>
      {busy==='optimize'&&<p role="status">正在优化对话数据库，请勿退出 Forge…</p>}
      {notice?.optimization&&<p role={notice.error?'alert':'status'} className="st-result">{notice.text}</p>}
    </section>
    <SearchIndexSettings {...{visibleSources,pretty}}/>
    {data&&<>
      <section aria-label="可清缓存">
        <div className="st-heading"><h3>可清缓存</h3>
          <span>已选 {chosen.length} 项 · 预计释放 {estimate}</span>
          <button className="minor" disabled={!!busy||!chosen.length} onClick={clean}><Trash2/>{cleanLabel}</button>
        </div>
        {busy==='clean'&&<p role="status">正在处理所选缓存…</p>}
        {data.caches.length?<FoldList items={data.caches} name="缓存" limit={8}>{item=>
          <Directory key={item.id} type="cache" item={item} reveal={reveal}>
            <input type="checkbox" aria-label={item.label} checked={selected.includes(item.id)} disabled={!!busy||!canClean(item)}
              onChange={e=>select(e.target.checked?[...selected,item.id]:selected.filter(id=>id!==item.id))}/>
          </Directory>
        }</FoldList>:<p>未发现可清理的缓存。</p>}
      </section>
      <section aria-label="目录占用">
        <h3>目录占用与用途</h3><p>已包含上方统计的缓存和历史备份。</p>
        <FoldList items={data.groups} name="目录" limit={8}>{item=>
          <Directory key={item.id} type="group" item={item} reveal={reveal} totalBytes={data.totalBytes}/>
        }</FoldList>
      </section>
      <WorkingCopies items={data.runtime??[]} status={data.status}/>
      {data.review?.length>0&&<section aria-label="需人工核对的大目录">
        <h3>需人工核对的大目录 · {data.review.length} 项</h3>
        <p>仅列出达到 64 MiB 的工作区 .cache 一级子目录和项目 bin、obj 目录。可能包含工具、实验数据或构建产物，仅可打开位置核对，不能自动清理。</p>
        <FoldList items={data.review} name="大目录">{item=><Directory key={item.id} type="review" item={item} reveal={reveal}/>}</FoldList>
      </section>}
      <section aria-label="历史备份">
        <h3>历史备份 · {data.backups.length} 项</h3>
        {data.backups.length?<><p>备份用于恢复数据，仅可打开位置。</p>
          <FoldList items={data.backups} name="备份">{item=><Directory key={item.id} type="backup" item={item} reveal={reveal}/>}</FoldList>
        </>:<p>未发现历史备份。</p>}
      </section>
      <section aria-label="数据库">
        <div className="st-heading"><h3>运行状态与数据库</h3>
          <button className="minor" disabled={!!busy} onClick={inspect}><ShieldCheck/>检查数据库</button>
        </div>
        {busy==='check'&&<p role="status">正在检查数据库…</p>}
        {check&&(check.ok?<p role="status" className="st-result">数据库检查通过</p>:<div role="alert">数据库检查未通过
          <FoldList items={check.issues} name="问题">{(issue,i)=><p key={i}>{issue}</p>}</FoldList></div>)}
        <StorageRow status={data.status}/>
        {data.dbError&&<p role="alert">数据库统计失败。{data.dbError}</p>}
        {data.db?<Database db={data.db}/>:!data.dbError&&<p>暂无数据库统计。</p>}
      </section>
    </>}
  </div>
}
