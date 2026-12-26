'use strict'
const {execFileSync}=require('node:child_process')

function formatNotes(message){
  const text=message.replace(/\r\n?/g,'\n').replace(/[<>`@\u0000-\u0008\u000b-\u001f\u007f\u202a-\u202e\u2066-\u2069]/g,'').trim()
  if(!text)throw Error('请在提交中写明本次预览版的改动')
  return text
}

function commitNotes(start,commit,run=execFileSync){
  // Read only commit messages. A REST commit response can include megabytes of patches.
  const messages=run('git',['log','--no-patch','--topo-order','--format=%B','-z',`${start}..${commit}`,'--'],
    {encoding:'utf8',windowsHide:true,maxBuffer:16*1024*1024})
  if(!messages)throw Error('发布范围内没有新提交')
  const rows=messages.split('\0')
  if(!rows.at(-1))rows.pop()
  return rows.map(formatNotes).join('\n\n')
}

module.exports={commitNotes}
