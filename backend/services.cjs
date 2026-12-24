'use strict';
const path=require('node:path');
const {execFile}=require('node:child_process');
const {promisify,stripVTControlCharacters}=require('node:util');
const run=promisify(execFile);
module.exports=({ompPath})=>{
  async function ps(args){
    const {stdout}=await run(ompPath,['ps',...args],{env:require('./engine.cjs').engineEnv(),windowsHide:true,encoding:'utf8',timeout:20000,maxBuffer:4*1024*1024});
    return stdout;
  }
  async function list(cwd){
    const {reports}=JSON.parse(await ps(['list','--json','--all']));
    const units=[];
    for(const {scope,units:group} of reports){
      if(scope.kind!=='project'||(cwd&&path.relative(scope.dir,cwd)))continue;
      for(const {kind,supervised,id,label,state,pids,startedAt,exitCode,generation} of group){
        if(kind!=='proc'||!supervised)continue;
        const unit={id,label,state,pids,startedAt,exitCode,generation};
        if(!cwd)unit.cwd=scope.dir;
        units.push(unit);
      }
    }
    return units.sort((a,b)=>b.startedAt-a.startedAt);
  }
  async function services({cwd}){
    if(!path.isAbsolute(cwd))throw Error('请选择项目目录');
    return list(cwd);
  }
  async function service({cwd,id,generation,action,text}){
    const unit=(await services({cwd})).find(u=>u.id===id);
    if(!unit)throw Error('该服务已不在本项目中');
    if(action==='logs')return {unit,text:stripVTControlCharacters(await ps(['logs',id,'--lines=1000']))};
    if(unit.generation!==generation)throw Error('服务进程已更换，请刷新后重试');
    if(action==='send'&&typeof text==='string'&&text.trim())await ps(['send',id,'--',text+'\n']);
    else if(action==='stop'||action==='restart')await ps([action,id]);
    else throw Error('无效的服务操作');
  }
  return {services,service,allServices:()=>list()};
};
