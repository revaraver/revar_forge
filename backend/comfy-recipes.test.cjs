'use strict'
const nodeTest = require('node:test')
const assert = require('node:assert/strict')
const { spawnSync } = require('node:child_process')
const { cpSync, mkdtempSync, readFileSync, writeFileSync, rmSync, readdirSync, existsSync } = require('node:fs')
const { tmpdir } = require('node:os')
const { resolve, join } = require('node:path')
const plugin = resolve(__dirname,'../plugins/local-comfyui')
const test = existsSync(plugin) ? nodeTest : nodeTest.skip
const call = (tool,args={})=>({method:'tools/call',params:{name:'comfy_'+tool,arguments:args}})
function mock() {
  const fs = require('node:fs'), {join}=require('node:path')
  const tag=require('node:crypto').createHash('sha256').update(process.env.COMFY_SESSION_ID).digest('hex')
  const post = body=>fs.appendFileSync('posts',JSON.stringify(body)+'\n')
  const loaders = {}
  const dir=join(process.env.TEST_PLUGIN,'templates')
  for (const file of fs.readdirSync(dir).filter(n=>/^\d/.test(n))) {
    for (const {class_type:name,inputs} of Object.values(JSON.parse(fs.readFileSync(join(dir,file))))) {
      for (const [key,value] of Object.entries(inputs)) if (/_name$/.test(key) && ['ckpt_name','unet_name','clip_name','vae_name','lora_name'].includes(key)) {
        const group=loaders[name] ||= {}
        const list=group[key] ||= []
        if (!list.includes(value)) list.push(value)
      }
    }
  }
  if (process.env.MODE==='alt') loaders.UNETLoader.unet_name=['new/moss_image_sft_int8_convrot.safetensors']
  if (process.env.MODE==='missing') loaders.CLIPLoader.clip_name=[]
  globalThis.fetch = async (url,opts)=>{
    const u=new URL(url), p=decodeURIComponent(u.pathname)
    assert.equal(u.hostname,'127.0.0.1')
    if (p.startsWith('/object_info/')) {
      const name=p.slice(13), required={}
      for (const [key,list] of Object.entries(loaders[name]||{})) required[key]=key==='unet_name'?['COMBO',{options:list}]:[list]
      if (name==='LoadImage') required.image=[['source.png']]
      if (name==='Test') required.count=['INT',{min:1,max:4}]
      if (name==='End') required.in=['IMAGE']
      return Response.json({[name]:{input:{required},output:['INT'],output_node:name.startsWith('Save')||name==='End'}})
    }
    if (p==='/status') return Response.json({holders:{'comfyui:forge':{}},lease_active:true})
    if (p==='/system_stats') return Response.json({system:{comfyui_version:'test'},devices:[]})
    if (p==='/queue') return Response.json({queue_running:[[0,'mine',{}, {forge_session:tag}]],queue_pending:[]})
    if (p.startsWith('/history/')) {
      const id=p.slice(9)
      if (id==='mine') return Response.json({})
      return Response.json({[id]:{prompt:[0,id,{}, {forge_session:id==='other'?'different':tag}],status:{status_str:'error',messages:[['execution_error',{node_id:'7',node_type:'KSampler',exception_message:'test error',traceback:['private']}]]}}})
    }
    if (p==='/comfy/submit' || p==='/prompt') {
      post({url,body:JSON.parse(opts.body)})
      if (process.env.MODE==='denied') return Response.json({error:'busy'},{status:503})
      return Response.json({prompt_id:'mine',number:8})
    }
    throw Error('unexpected URL '+url)
  }
}
function run(messages,mode='',voices) {
  const root=mkdtempSync(join(tmpdir(),'forge-comfy-recipes-'))
  try {
    const entry=voices?join(root,'plugin'):plugin
    if (voices) {
      cpSync(plugin,entry,{recursive:true,filter:file=>file===plugin||file===join(plugin,'templates')||/\.(json|mjs)$/.test(file)})
      writeFileSync(join(entry,'templates','voices.json'),JSON.stringify(voices))
    }
    const file=join(root,'offline.cjs')
    writeFileSync(file,`const assert=require('node:assert/strict');(${mock})()`)
    const child=spawnSync(process.execPath,['--require',file,join(entry,'main.mjs')],{
      env:{SystemRoot:process.env.SystemRoot||'',TEMP:root,TMP:root,HOME:root,USERPROFILE:root,
        COMFY_SESSION_ID:'test-session',FORGE_COMFY_DATA_DIR:root,FORGE_COMFY_GUARD:'1',TEST_PLUGIN:entry,MODE:mode},
      encoding:'utf8',windowsHide:true,cwd:root,timeout:12000,
      input:messages.map((m,id)=>JSON.stringify({...m,id,jsonrpc:'2.0'})).join('\n')+'\n'
    })
    assert.ifError(child.error)
    assert.equal(child.status,0,child.stderr)
    const replies=child.stdout.trim().split('\n').map(s=>{
      const {result}=JSON.parse(s)
      return !result.content?result:result.isError?{error:result.content[0].text}:JSON.parse(result.content[0].text)
    })
    assert.equal(replies.length,messages.length)
    assert.deepEqual(readdirSync(join(root,'workers')),[])
    const posts=readdirSync(root).includes('posts')?readFileSync(join(root,'posts'),'utf8').trim().split('\n').map(s=>JSON.parse(s)):[]
    return {replies,posts}
  } finally { rmSync(root,{recursive:true,force:true,maxRetries:4}) }
}

test('MCP advertises loaded version, guard and 13 templates without full node scan',()=>{
  const {replies:[init,list,status,library,models,detail,bad],posts}=run([{method:'initialize'},{method:'tools/list'},call('status'),call('list_workflows'),call('list_models',{filter:'moss'}),call('node_info',{node:'UNETLoader'}),call('inspect',{verbose:true})])
  assert.equal(init.serverInfo.version,require(join(plugin,'plugin.json')).version)
  assert.equal(status.mcp.version,init.serverInfo.version)
  assert.equal(status.guard.forge_active,true)
  assert.equal(status.guard.route,'guard')
  assert.equal(library.workflows.length,13)
  for (const r of library.workflows) assert.ok(list.tools.some(t=>t.name===r.tool))
  assert.ok(library.voices.length>0)
  assert.ok(library.voices.every(v=>v.design))
  assert.ok(models.models.some(m=>m.family==='moss' && m.group==='diffusion_models'))
  assert.ok(detail.required.unet_name.options.some(s=>s.includes('moss')))
  assert.match(bad.error,/verbose/)
  assert.equal(posts.length,0)
})

test('public voices resolve by name and apply the listed instruction and seed without reference media',()=>{
  const {replies:[{voices}]}=run([call('list_workflows')])
  const {replies,posts}=run(voices.flatMap(({id,name})=>[
    call('list_workflows',{preset_id:id}),call('voice_design',{voice:name,text:'test',dry_run:true})
  ]))
  for (const i of voices.keys()) {
    const design=replies[2*i], result=replies[2*i+1]
    assert.equal(design.source,undefined)
    assert.ok(design.design_instruct.trim())
    assert.equal(result.valid,true)
    assert.equal(result.workflow[1].inputs.instruct,design.design_instruct)
    assert.equal(result.workflow[1].inputs.seed,design.design_seed)
  }
  assert.equal(posts.length,0)
})

test('documented style numbers apply to both supported engines without replacing the subject',()=>{
  const styles=['01','02','03']
  const {replies,posts}=run(styles.flatMap(style=>['moss','illustrious'].map(engine=>
    call('txt2img',{engine,style,prompt:'湖畔',dry_run:true}))))
  for (const result of replies) {
    assert.equal(result.valid,true)
    const positive=result.workflow[result.engine==='moss'?4:3].inputs.text
    assert.match(positive,/\S\n湖畔$/)
  }
  assert.equal(posts.length,0)
})

test('all templates prepare offline with supplied dependencies, isolated defaults and no queue writes',()=>{
  const inputs=[...['moss','illustrious','krea2','minimax'].map(engine=>['txt2img',{engine}]),
    ['edit',{image:'source.png'}],['inpaint_diff',{image:'source.png',mask:'mask.png'}],['cutout_rgba',{image:'source.png'}],['minimax_video',{}],
    ...['minimax3','acestep15','yue2','stable_audio3'].map(engine=>['music',{engine}]),['voice_design',{voice:'旁白',text:'test',seed:0}],
    ['minimax_image',{ref_images:['source.png']}],['img2img',{image:'source.png'}]]
  const {replies,posts}=run(inputs.map(([name,a])=>call(name,{...a,dry_run:true,...(['voice_design','cutout_rgba'].includes(name)?{}:{prompt:'test'})})))
  for (const [i,r] of replies.entries()) assert.equal(r.valid,true,`${inputs[i][0]} ${r.error||r.issues}`)
  assert.equal(replies[12].workflow[1].inputs.seed,0)
  assert.equal(replies[14].workflow['6'].class_type,'VAEEncode')
  assert.equal(posts.length,0)
})

test('style sampling and explicit overrides, bounded batch and model fallback use one guarded session submission',()=>{
  const {replies:[r],posts}=run([call('txt2img',{engine:'moss',style:'01',prompt:'雨夜',seed:25,steps:30,batch_size:2})],'alt')
  assert.equal(r.prompt_id,'mine')
  assert.equal(posts.length,1)
  assert.equal(posts[0].url,'http://127.0.0.1:17890/comfy/submit')
  const {prompt:w,extra_data}=posts[0].body
  assert.equal(extra_data.forge_workflow,'moss')
  assert.match(extra_data.forge_session,/^[a-f0-9]{64}$/)
  assert.match(w[1].inputs.unet_name,/int8/)
  assert.equal(w[7].inputs.scheduler,'sgm_uniform')
  assert.equal(w[7].inputs.steps,30)
  assert.equal(w[6].inputs.batch_size,2)
  assert.ok(w[4].inputs.text.endsWith('雨夜'))
})

test('reject missing dependencies, invalid arguments, unavailable explicit model and reference-only voice before queue',()=>{
  const voices={reference:{display_name:'Reference',aliases:['sample']}}
  const {replies,posts}=run([call('txt2img',{prompt:'test'}),call('txt2img',{prompt:'test',batch_size:10}),call('voice_design',{text:'test',voice:'sample'}),call('txt2img',{prompt:'test',checkpoint:'moss_absent.safetensors'}),call('edit',{prompt:'test',image:'../other.png'})],'missing',voices)
  assert.match(replies[0].error,/clip_name/)
  assert.match(replies[1].error,/batch_size/)
  assert.match(replies[2].error,/参考记录/)
  assert.match(replies[3].error,/absent/)
  assert.match(replies[4].error,/相对文件名/)
  assert.equal(posts.length,0)
})

test('guard rejection never retries, wait preserves ownership and reports only relevant node error',()=>{
  const {replies:[failed,r,other,e],posts}=run([call('txt2img',{prompt:'test'}),call('wait',{prompt_id:'mine',timeout_seconds:0}),call('wait',{prompt_id:'other'}),call('wait',{prompt_id:'failed'})],'denied')
  assert.match(failed.error,/busy/)
  assert.equal(posts.length,1)
  assert.equal(r.status,'running')
  assert.match(other.error,/其他会话/)
  assert.equal(e.error.node_type,'KSampler')
  assert.doesNotMatch(JSON.stringify(e),/private/)
})

test('validate detects cycles, missing inputs, incompatible ports and numeric bounds',()=>{
  const workflow={a:{class_type:'Test',inputs:{count:8}},b:{class_type:'End',inputs:{in:['a',0]}},c:{class_type:'End',inputs:{in:['c',0]}},d:{class_type:'End',inputs:{}}}
  const {replies:[report],posts}=run([call('validate',{workflow})])
  assert.equal(report.valid,false)
  for (const issue of ['循环','缺少','范围','IMAGE']) assert.ok(report.issues.join().includes(issue))
  assert.equal(posts.length,0)
})
