'use strict';
const fs=require('node:fs/promises');
const path=require('node:path');
const os=require('node:os');
const {engineEnv,terminalEnv}=require('./engine.cjs');
const {execFile}=require('node:child_process');
const run=require('node:util').promisify(execFile);
const maxText=1024*1024;
const size=(v,d)=>Math.min(600,Math.max(2,Math.floor(Number(v)||d)));
const textOf=v=>typeof v==='string'?v:Array.isArray(v)?v.map(textOf).join('\n'):v?.text||v?.output||v?.delta||textOf(v?.content??'');
module.exports=function({broadcast,call,ompPath,modes}){
  const logs=new Map(), terminals=new Map();
  const keyOf=p=>JSON.stringify([p.id,p.key]);
  function observe({id,frame:f}){
    if(!f?.toolCallId || !['tool_execution_start','tool_execution_update','tool_stream_update','tool_execution_end'].includes(f.type))return;
    if(!logs.has(id))logs.set(id,new Map());
    const group=logs.get(id), jobId=f.toolCallId;
    if(f.type==='tool_execution_start'){
      if(!['bash','shell','exec','eval','task','powershell','terminal'].includes(f.toolName))return;
      group.set(jobId,{jobId,title:(f.args?.i||f.args?.name||f.args?.command||f.toolName).slice(0,100),text:'',status:'running'});
      if(group.size>100){for(const [key,j] of group)if(j.status!=='running'){group.delete(key);break;}}
    }
    const job=group.get(jobId);if(!job)return;
    const output=textOf(f.result??f.partialResult??f.delta??f.chunk??f.text);
    if(output)job.text=(f.type==='tool_stream_update'?job.text+output:output).slice(-256*1024);
    if(f.type==='tool_execution_end')job.status=f.isError?'error':'done';
    broadcast({type:'jobs',id});
  }
  const getTerminal=p=>{const t=terminals.get(keyOf(p));if(!t||t.exited||t.closing)throw Error('终端已关闭');return t;};
  return {
    observe,
    remember(id,messages){
      const group=logs.get(id)||new Map();
      for(let i=messages.length-1;i>=0&&group.size<100;i--){
        const m=messages[i];
        if(m.role!=='toolResult'||!m.toolCallId||group.has(m.toolCallId)||!['bash','shell','exec','eval','task','powershell','terminal'].includes(m.toolName))continue;
        group.set(m.toolCallId,{jobId:m.toolCallId,title:m.toolName,text:textOf(m.content).slice(-256*1024),status:m.isError?'error':'done'});
      }
      if(group.size)logs.set(id,group);
    },
    async jobs({id,summary}){
      const entries=new Map(logs.get(id));
      for(const job of await call('nativeJobs',{id})){
        if(summary){entries.set(job.jobId,job);continue;}
        const related=Array.from(entries.values()).find(item=>item.text?.includes('proc://'+job.jobId));
        entries.set(job.jobId,related?{...job,text:[job.text,related.text].filter(Boolean).join('\n')}:job);
      }
      return Array.from(entries.values(),j=>summary?{...j,text:undefined}:j).reverse().sort((a,b)=>Number(b.status==='running')-Number(a.status==='running'));
    },
    async paths({cwd,path:target}){
      const dir=path.resolve(cwd,target||'.');
      const files=await fs.readdir(dir,{withFileTypes:true});
      return files.map(f=>({name:f.name,dir:f.isDirectory(),path:path.join(dir,f.name)})).sort((a,b)=>Number(b.dir)-Number(a.dir)||a.name.localeCompare(b.name,'zh-CN',{numeric:true}));
    },
    async readFile({cwd,path:target}){
      const p=path.resolve(cwd,target), mime=({png:'image/png',jpg:'image/jpeg',jpeg:'image/jpeg',webp:'image/webp',gif:'image/gif',bmp:'image/bmp',avif:'image/avif'})[path.extname(p).slice(1).toLowerCase()];
      const f=await fs.open(p,'r');
      try{
        const info=await f.stat(); if(!info.isFile())throw Error('请选择文件进行预览');
        const media=({mp4:'video/mp4',webm:'video/webm',mov:'video/quicktime',m4v:'video/mp4',mp3:'audio/mpeg',wav:'audio/wav',ogg:'audio/ogg',m4a:'audio/mp4',flac:'audio/flac'})[path.extname(p).slice(1).toLowerCase()];
        if(media)return {mime:media,url:require('node:url').pathToFileURL(p).href};
        if(mime){if(info.size>18*maxText)throw Error('图片过大，请用外部程序打开');return {mime,url:`data:${mime};base64,`+await f.readFile('base64')};}
        const b=Buffer.allocUnsafe(Math.min(info.size,maxText));const {bytesRead}=await f.read(b,0,b.length,0);
        const data=b.subarray(0,bytesRead);if(data.includes(0))throw Error('二进制文件，请使用外部程序打开');
        return {text:data.toString('utf8'),truncated:info.size>maxText};
      }finally{await f.close();}
    },
    async diff({cwd}){
      const git=async(...args)=>(await run('git',['-c','core.quotepath=false','--no-optional-locks',...args],{cwd,windowsHide:true,encoding:'utf8',maxBuffer:12*maxText,timeout:15000})).stdout;
      const status=await git('status','--porcelain=v1','-z','--no-renames');
      const entries=status.split('\0').filter(Boolean),files=entries.map(s=>s.slice(3));
      if(!entries.length)return {text:'',files};
      const diffs=await Promise.all([['--cached'],[]].map(args=>git('diff','--no-ext-diff','--no-textconv','--no-color',...args,'--')));
      const untracked=entries.filter(s=>s.startsWith('??')).map(s=>'+ '+s.slice(3));
      return {text:[...diffs,untracked.length?'未跟踪文件\n'+untracked.join('\n'):''].filter(Boolean).join('\n'),files};
    },
    liveTerminals:()=>Array.from(terminals.values()).filter(t=>!t.exited).length,
    terminals(){
      const result=[];
      for(const {id,key,proc,exited} of terminals.values())if(!exited)result.push({id,key,pid:proc.pid});
      return result;
    },
    termOpen(p,native){
      const {id,key,cwd}=p,k=keyOf(p);let t=terminals.get(k);
      if(t?.closing)throw Error('终端正在关闭');
      if(!t){
        const pty=require('node-pty');
        if(key.startsWith('mode-')&&!native)throw Error('原生模式已退出')
        const cli=!!native||key.startsWith('cli-');
        const shell=cli?ompPath:process.platform==='win32'?'powershell.exe':(process.env.SHELL||'/bin/sh');
        const args=native?.args||(!cli&&process.platform==='win32'?['-NoLogo']:[]);
        const env=native?.env||(cli?engineEnv():terminalEnv());
        const proc=pty.spawn(shell,args,{cwd:cwd||os.homedir(),cols:size(p.cols,100),rows:size(p.rows,24),name:'xterm-256color',env:{...env,TERM:'xterm-256color'}});
        t={id,key,proc,buffer:'',exited:false};terminals.set(k,t);
        proc.onExit(({exitCode})=>{
          if(terminals.get(k)!==t)return;
          t.exited=true;
          if(native||t.closing){
            terminals.delete(k);
            if(native&&modes.get(id)?.key===key){const mode=modes.get(id);mode.jobs?.close();modes.delete(id);broadcast({type:'nativeMode',id,sid:mode.sid,mode:null});}
            broadcast({type:'terminals',id});
            t.closing?.resolve();
          }else{
            const text=`\r\n[终端已退出 · ${exitCode}]\r\n`;
            t.buffer+=text;broadcast({type:'term',id,key,text,exited:true});
          }
        });
        proc.onData(text=>{if(terminals.get(k)!==t)return;t.buffer=(t.buffer+text).slice(-256*1024);broadcast({type:'term',id,key,text});});
        broadcast({type:'terminals',id});
      }
      return {buffer:t.buffer,exited:t.exited};
    },
    termInput(p){getTerminal(p).proc.write(p.text);},
    termResize(p){getTerminal(p).proc.resize(size(p.cols,80),size(p.rows,24));},
    termClose(p){
      const k=keyOf(p),t=terminals.get(k);
      if(p.expectedPid!==undefined&&(!Number.isSafeInteger(p.expectedPid)||p.expectedPid<=0||t?.proc.pid!==p.expectedPid))throw Error('终端进程已变化，请重新确认');
      if(!t||t.exited){terminals.delete(k);return;}
      if(!t.closing){
        t.closing=Promise.withResolvers();
        try{t.proc.kill();}catch(error){t.closing=null;throw error;}
      }
      return t.closing.promise;
    }
  };
};
