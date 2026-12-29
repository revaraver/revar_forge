'use strict'
const fs=require('node:fs')
const path=require('node:path')
const {uuid,hash,readClosed,stamp}=require('./conversation-bundle.cjs')
const {leases}=require('./conversation-primary.cjs')
const {repairAudio}=require('./conversation-audio.cjs')

// A repair is opt-in. Its journal and clip backups live outside the runtime
// tree and are checked again before touching the single writer's snapshot.
async function applyPending(db,options) {
  const {dataDir,ompPath}=options
  const marker=path.join(dataDir,'pending-audio-repair.json')
  if(!fs.existsSync(marker))return false
  const request=readClosed(marker)
  const {id,digests,backup}=JSON.parse(request)
  if(!ompPath || uuid(id)!==id || !Array.isArray(digests) || !digests.length ||
     !digests.every(d=>typeof d==='string' && /^[0-9a-f]{64}$/.test(d)))throw Error('音频修复参数无效')
  const dir=path.join(dataDir,'..','backups','audio-'+id)
  const journal=readClosed(path.join(dir,'journal.jsonl'))
  if(hash(journal)!==backup.journal || hash(readClosed(path.join(dir,'clips.zip')))!==backup.clips)throw Error('音频备份校验失败')
  const clips=new Set()
  const saved=require('./conversation-journal.cjs').inspectJournal(journal,{visit:(_event,entry)=>{
    const m=entry.message
    if(m?.role!=='toolResult' || m.toolName!=='forge_video_read' || !Array.isArray(m.content))return
    for(const block of m.content)if(block.type==='audio' && block.mimeType==='audio/wav')clips.add(block.data)
  }})
  if(saved.id!==id || digests.some(d=>!clips.has('blob:sha256:'+d)))throw Error('待清理音频与备份会话不符')
  const {held,unknown}=await leases(ompPath,[id])
  if(held.size || unknown.size)throw Error('目标会话仍有租约或无法确认占用')
  const {changed}=repairAudio(db,options,{id,digests})
  // FOMP uses a hash file plus an optional .wav hard link. A clip may still
  // belong to a fork, an inactive branch, or an unrelated conversation.
  for(const digest of digests) {
    if(db._sql.get`SELECT 1 FROM files WHERE name=${'blobs/'+digest} LIMIT 1`)continue
    for(const ext of ['', '.wav']) {
      const file=path.join(dataDir,'runtime','blobs',digest+ext)
      const stat=fs.lstatSync(file,{throwIfNoEntry:false})
      if(!stat)continue
      const bytes=readClosed(file)
      if(bytes.toString('ascii',0,4)!=='RIFF' || bytes.toString('ascii',8,12)!=='WAVE' ||
         hash(bytes)!==digest || stamp(stat)!==stamp(fs.lstatSync(file)))throw Error('音频工作副本与归档不符')
      fs.unlinkSync(file)
    }
  }
  if(readClosed(marker).equals(request))fs.unlinkSync(marker)
  console.log('已处理会话历史音轨',id,changed)
  return true
}
module.exports={applyPending}
