'use strict'
const fs=require('node:fs')
const path=require('node:path')
const {Worker,workerData,parentPort}=require('node:worker_threads')

function run({root,operation,items}) {
  const data=path.join(root,'data')
  if(operation==='check')return require('./storage-database.cjs').checkDatabase(data)
  const {scanFiles,cleanFiles}=require('./storage-files.cjs')
  if(operation==='clean')return cleanFiles(root,items)
  const report=scanFiles(root)
  try { report.db=require('./storage-database.cjs').scanDatabase(data) }
  catch(error){report.db=null;report.dbError=error.message}
  return report
}
if(parentPort&&workerData?.storageManager)parentPort.postMessage(run(workerData))

module.exports=function createStorageManager({root,status,workers,openPath}) {
  let running,locations=new Map()
  function execute(operation,items) {
    if(running){
      if(operation!=='clean'&&operation===running.operation)return running.task
      throw Error('存储操作进行中，请稍后再试')
    }
    const task=new Promise((resolve,reject)=>{
      const worker=new Worker(__filename,{workerData:{storageManager:true,root,operation,items}})
      worker.once('message',resolve)
      worker.once('error',reject)
      worker.once('exit',code=>reject(Error(`存储任务提前退出 (${code})`)))
    }).finally(()=>{running=null})
    running={operation,task}
    return task
  }
  return {
    async storageScan(){
      const report=await execute('scan')
      const [current,processes]=await Promise.all([status().catch(error=>({mode:'error',error:error.message})),
        report.runtime.length ? workers().catch(()=>[]) : []])
      const titles=new Map(report.db?.largest.map(row=>[row.id,row.title]))
      const busy=new Map(processes.map(w=>[w.sid||w.id,!!w.busy]))
      const runtime=report.runtime.map(row=>({...row,title:titles.get(row.id),busy:busy.get(row.id)??null}))
      const paths=new Map()
      for(const [kind,items] of [['group',report.groups],['cache',report.caches],['backup',report.backups],['review',report.review]]){
        for(const item of items)if(item.path)paths.set(`${kind}:${item.id}`,item.path)
      }
      locations=paths
      return {...report,runtime,status:current}
    },
    storageCheck:()=>execute('check'),
    storageClean:({items})=>execute('clean',items),
    async storageReveal({type,id}){
      const dir=locations.get(`${type}:${id}`)
      if(!dir)throw Error('请重新扫描后再打开目录')
      const relative=path.relative(root,dir)
      if(path.isAbsolute(relative)||relative.split(path.sep).includes('..'))throw Error('目录超出独立数据范围')
      let current=root
      for(const segment of relative.split(path.sep)){
        current=path.join(current,segment)
        if(!fs.lstatSync(current).isDirectory())throw Error('目录已更改，请重新扫描')
      }
      const error=await openPath(dir)
      if(error)throw Error(error)
    }
  }
}
