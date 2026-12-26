'use strict'
const fs=require('node:fs'),path=require('node:path'),{randomUUID}=require('node:crypto')

const {selectors}=require('./effort.mjs')

function validate({enabled,model,followCurrent=false,thinkingLevel}) {
  if(typeof enabled!=='boolean'||typeof followCurrent!=='boolean'||typeof model!=='string'||model.length>512||
      (model&&!/^[^/\s\x00-\x1f]+\/[^\s\x00-\x1f]+$/u.test(model))||enabled&&!model&&!followCurrent)throw Error('请选择有效的命名模型')
  // Keep the last fixed model and effort separate from the dynamic choice.
  const settings=followCurrent ? {enabled,model,followCurrent} : {enabled,model}
  if(thinkingLevel!=null){
    if(!model||!selectors.includes(thinkingLevel))throw Error('请选择有效的命名模型和思考强度')
    settings.thinkingLevel=thinkingLevel
  }
  return settings
}

module.exports=function titleSettings(dataDir,onChange){
  const file=path.join(dataDir,'title-settings.json')
  let current={enabled:false,model:'',followCurrent:true}
  try {current=validate(JSON.parse(fs.readFileSync(file,'utf8')))}
  catch(error){if(error.code!=='ENOENT')console.warn('对话命名配置无法读取，已暂停自动命名')}
  return (input={})=>{
    if(Object.keys(input).length){
      const next=validate(input),tmp=file+'.'+randomUUID()
      fs.mkdirSync(dataDir,{recursive:true})
      try{
        fs.writeFileSync(tmp,JSON.stringify(next,null,2),{flag:'wx',flush:true})
        fs.renameSync(tmp,file)
      }finally{fs.rmSync(tmp,{force:true})}
      current=next
      onChange?.()
    }
    return current
  }
}
