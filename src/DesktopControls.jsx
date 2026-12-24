import React,{useState} from 'react'
import {RotateCcw} from 'lucide-react'

const bindings=[['settings','工作台设置','Ctrl+,'],['commands','命令面板','Ctrl+Shift+P'],['tasks','任务中心','Ctrl+Shift+J'],['new','新建对话','Ctrl+N'],['context','上下文','Ctrl+Shift+U'],['artifacts','产物中心','Ctrl+Shift+A'],['changes','修改时间线','Ctrl+Shift+D'],['terminal','终端','Ctrl+`']]
function chord(e){
  if(e.isComposing||e.metaKey||!e.ctrlKey||e.altKey||!(/^[a-z,`0-9]$/i.test(e.key)))return ''
  return `Ctrl+${e.shiftKey?'Shift+':''}${e.key.toUpperCase()}`
}
const binding=(key,initial)=>localStorage.getItem('forge.shortcut.'+key)||initial
export function desktopShortcut(e){
  const actual=chord(e)
  if(actual)return bindings.find(([key,,initial])=>binding(key,initial)===actual)?.[0]
}
export function Shortcuts({Row,toast}){
  const [listening,listen]=useState(null)
  const [version,refresh]=useState(0)
  function assign(key,value){
    const conflict=bindings.find(([k,,d])=>k!==key&&binding(k,d)===value)
    if(conflict)return toast('快捷键已分配给「'+conflict[1]+'」')
    if(!value||bindings.some(([k,,d])=>k!==key&&d===value)||['Ctrl+C','Ctrl+V','Ctrl+X','Ctrl+Z','Ctrl+A','Ctrl+Y','Ctrl+S','Ctrl+K','Ctrl+F','Ctrl+B','Ctrl+W','Ctrl+T','Ctrl+R','Ctrl+Shift+B'].includes(value))return toast('请用未占用的 Ctrl + 字母或 Ctrl + Shift + 字母')
    localStorage.setItem('forge.shortcut.'+key,value);listen(null);refresh(version+1)
  }
  return <><h3>键盘</h3>{bindings.map(([key,name,initial])=><Row name={name} key={key}>
    {binding(key,initial)!==initial&&<button className="icon" title="恢复默认快捷键" onClick={()=>assign(key,initial)}><RotateCcw/></button>}
    <button className="minor" onClick={()=>listen(key)} onBlur={()=>listen(null)} onKeyDown={e=>{
      if(listening!==key||['Shift','Control','Alt','Tab'].includes(e.key))return
      e.preventDefault();e.stopPropagation();if(e.key==='Escape')listen(null);else assign(key,chord(e))
    }}><kbd>{listening===key?'按下组合键…':binding(key,initial)}</kbd></button></Row>)}
    {[['全局搜索','Ctrl+K'],['对话内搜索','Ctrl+F'],['项目栏','Ctrl+B'],['右侧工作区','Ctrl+Shift+B']].map(([name,key])=><Row key={name} name={name}><kbd>{key}</kbd></Row>)}</>
}
export function LocalOptions({Row}){
  const [,refresh]=useState(0)
  function field(name,key,choices,desc){
    const store='forge.'+key
    return <Row key={key} name={name} desc={desc}><select aria-label={name} value={localStorage.getItem(store)||Object.keys(choices)[0]} onChange={e=>{localStorage.setItem(store,e.target.value);refresh(n=>n+1)}}>
      {Object.entries(choices).map(([key,label])=><option key={key} value={key}>{label}</option>)}
    </select></Row>
  }
  return <><h3>对话</h3>
    {field('运行时按 Enter','queue',{followUp:'排队',steer:'优先引导'},'Alt + Enter 始终优先引导。Shift + Enter 换行。')}
    {field('过程收起时机','foldTiming',{state:'跟随执行状态',delay:'每步结束 5 秒后'},'开启自动折叠时，思考文字结束后至少保留 5 秒。执行组中最近一段思考会等到下一段思考开始或本轮结束后再收起。')}
    {field('对话文件链接','link',{external:'系统默认应用',preview:'内置预览'},'Ctrl + 单击直接预览，目录始终在文件管理器中打开。')}
    {field('对话网页链接','browser',{external:'系统浏览器',internal:'工作区浏览器'})}
    <h3>终端</h3>{field('终端字号','terminalSize',{'13':'13 px','14':'14 px','15':'15 px','16':'16 px','18':'18 px','20':'20 px'},'下次打开终端时使用，不影响已启动的进程。')}
    {field('终端回滚行数','scrollback',{'8000':'8,000','16000':'16,000','32000':'32,000','64000':'64,000'},'仅影响新终端视图保留的输出。')}
  </>
}
