import { randomInt } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { validate } from './nodes.mjs'
import { inputFile } from './jobs.mjs'
import { tool } from './stdio.mjs'
import { hasLocalNative, loadLocalNative } from './native-bridge.mjs'

const read = file => JSON.parse(readFileSync(new URL(`./templates/${file}.json`, import.meta.url),'utf8'))
const styles = read('styles'), voices = read('voices')
const recipes = {
  minimax:'01_minimax_h3_image', moss:'02_t2i_moss', illustrious:'03_t2i_illustrious',
  inpaint:'04_inpaint_diff', cutout:'05_cutout_birefnet', video:'06_video_minimax_h3', edit:'07_edit_moss',
  minimax3:'08_music_minimax3', acestep15:'09_music_acestep15', yue2:'10_music_yue2',
  stable_audio3:'11_music_stable_audio3', voice:'12_voice_design_qwen3', krea2:'13_t2i_krea2'
}
const templates = Object.fromEntries(Object.entries(recipes).map(([name,file])=>[name,read(file)]))
const text = { type:'string' }, flag = { type:'boolean' }, prompt = { ...text, minLength:1 }
const num = (minimum,maximum) => ({type:'number',minimum,maximum})
const int = (min,max) => ({...num(min,max),type:'integer'})
const one = (...values) => ({...text,enum:values})
const common = { dry_run:{ ...flag,description:'仅解析和检查，返回工作流，不排队' } }
const sampling = { prompt, seed:int(0,Number.MAX_SAFE_INTEGER), steps:int(1,150), cfg:num(0,50), ...common }
const size = { width:int(64,4096),height:int(64,4096) }
const negative = { negative_prompt:text, sampler_name:text, scheduler:text }
const refs = {type:'array',items:prompt,maxItems:9}
const image = { ...prompt,description:'ComfyUI input 中的相对文件名，可用 comfy_upload_input 导入' }
const draw = { ...sampling, ...size, ...negative, checkpoint:prompt, style:prompt,
  loras:{type:'array',maxItems:8,items:{type:'object',required:['name'],additionalProperties:false,properties:{name:prompt,strength:num(-4,4)}}} }
const t2i = ['moss','illustrious','krea2','minimax']
const music = ['minimax3','acestep15','yue2','stable_audio3']
function preset(library, name) {
  const hit = Object.entries(library).find(([id,p])=>[id,p.display_name,...p.aliases].some(k=>k.toLowerCase()===name.toLowerCase()))
  if (!hit) throw Error(`找不到预设 ${name}，请用 comfy_list_workflows 查看`)
  return hit[1]
}
function list({ preset_id, engine }) {
  if (preset_id) return preset({...styles,...voices},preset_id)
  if (engine) return { engine, template:templates[engine] }
  return { workflows:Object.entries(recipes).map(([id,file])=>({id,file,tool:t2i.includes(id)?'comfy_txt2img':music.includes(id)?'comfy_music':
    ({edit:'comfy_edit',video:'comfy_minimax_video',voice:'comfy_voice_design',inpaint:'comfy_inpaint_diff',cutout:'comfy_cutout_rgba'})[id]})),
    styles:Object.entries(styles).map(([id,p])=>({id,name:p.display_name,engines:Object.keys(p.engines)})),
    voices:Object.entries(voices).map(([id,p])=>({id,name:p.display_name,design:!!p.design_instruct})),
    ...(hasLocalNative && {native:{tela:['comfy_minimax_image','comfy_minimax_video'],sdcpp:['comfy_sdcpp_video'],anime4k:['comfy_anime4k'],qwen3:['comfy_voice_design'],cache:'comfy_native_cache'}}),
    note:'模板可离线查看。用 dry_run 核对本机实际依赖。音色 design=false 仅供参考。' }
}
function addImage(w,id,name) {
  w[id] = {class_type:'LoadImage',inputs:{image:inputFile(name)}}
  return [String(id),0]
}
function applySampler(inputs, a) {
  for (const k of ['steps','cfg','sampler_name','scheduler','denoise']) if (a[k] !== undefined) inputs[k] = a[k]
}
function resize(inputs,a,multiple) {
  for (const k of ['width','height']) if (a[k] !== undefined) {
    if (a[k] % multiple) throw Error(`${k} 必须为 ${multiple} 的倍数`)
    inputs[k] = a[k]
  }
}
function loras(w, sampler, entries, clips) {
  let model=sampler.model, clip=clips?.[0].clip
  for (const [i,item] of (entries || []).entries()) {
    const id = String(201+i), strength = item.strength ?? 0.8
    w[id] = { class_type:clip?'LoraLoader':'LoraLoaderModelOnly', inputs:{model,lora_name:item.name,strength_model:strength} }
    if (clip) {
      Object.assign(w[id].inputs,{clip,strength_clip:strength})
      clip=[id,1]
      for (const c of clips) c.clip=clip
    }
    model=[id,0]
  }
  sampler.model=model
}
function video(w,a) {
  const cond = w[6].inputs
  resize(cond,a,32)
  cond.prompt=a.prompt
  if (a.frames) cond.length=a.frames
  if (a.steps) w[10].inputs.steps=a.steps
  if (!a.use_vsa || a.last_frame) { delete w[144]; w[142].inputs.model=['1',0] }
  if (a.first_frame || a.last_frame) {
    if (a.ref_images?.length || !a.first_frame) throw Error('首尾帧模式需要首帧且不能同时使用参考图组')
    if (a.last_frame) w[1].inputs.unet_name='MiniMax H3/minimax_h3_fl2va_pruned_int8_convrot.safetensors'
    w[6].class_type='MiniMaxH3ImageToVideo'
    delete cond.ref_image_size; delete cond.audio_vae
    cond.first_frame=addImage(w,50,a.first_frame)
    if (a.last_frame) cond.last_frame=addImage(w,51,a.last_frame)
  } else a.ref_images?.forEach((file,i)=>{cond['ref_images.ref_image_'+i]=addImage(w,50+i,file)})
  if (a.lock_audio) {
    w[70]={class_type:'LoadAudio',inputs:{audio:inputFile(a.lock_audio)}}
    w[71]={class_type:'VAEEncodeAudio',inputs:{audio:['70',0],vae:['5',0]}}
    w[72]={class_type:'MiniMaxH3LockAudioLatent',inputs:{target_latent:['6',1],audio_latent:['71',0]}}
    w[12].inputs.latent_image=['72',0]
  }
}
function compose(engine,a) {
  const w=structuredClone(templates[engine]), n=id=>w[id].inputs, strict=new Set()
  let seed=a.seed ?? randomInt(2147483647)
  if (a.checkpoint) {
    const family = {moss:/moss/i,krea2:/krea2/i,minimax:/minimax.?h3.?image/i,illustrious:/illustrious/i}[engine]
    if (family && !family.test(a.checkpoint)) throw Error('未确认权重与 '+engine+' 匹配：'+a.checkpoint+'，请核对后使用自定义工作流')
    const key = 'ckpt_name' in n(1) ? 'ckpt_name':'unet_name'
    n(1)[key]=a.checkpoint
    strict.add('1.'+key)
  }
  if (engine==='minimax') {
    if (a.batch_size > 1) throw Error("MiniMax 图像模板仅支持单张，请改用其他文生图引擎或 batch_size=1")
    if (a.style || a.negative_prompt || a.loras?.length) throw Error('MiniMax H3 使用零负条件，不接受画风、负提示词或 LoRA')
    if (a.quality==='high') {
      n(1).unet_name='minimax_h3_image_pruned_int8_convrot.safetensors'
      n(2).clip_name='qwen3vl_32b_minimax_h3_int8_convrot.safetensors'
    }
    resize(n(4),a,32); n(4).prompt=a.prompt
    a.ref_images?.forEach((file,i)=>{n(4)['images.image_'+i]=addImage(w,50+i,file)})
    applySampler(n(6),a)
  } else if (t2i.includes(engine)) {
    const xl=engine==='illustrious', pos=n(xl?3:4), neg=n(xl?4:5), sampler=n(xl?6:7)
    if (a.style) {
      const presetData=preset(styles,a.style).engines[engine]
      if (!presetData) throw Error(`该画风不支持 ${engine}`)
      pos.text=presetData.positive_prefix+'\n'
      neg.text=presetData.negative_prompt
      applySampler(sampler,presetData)
      for (const [path,value] of Object.entries(presetData.overrides||{})) sampler[path.split('.')[1]]=value
    }
    pos.text+=a.prompt
    neg.text=a.negative_prompt ?? neg.text
    applySampler(sampler,a)
    loras(w,sampler,a.loras,xl?[pos,neg]:null)
    if (a.image) {
      w[xl?5:6]={class_type:'VAEEncode',inputs:{pixels:addImage(w,50,a.image),vae:[xl?'2':'3',0]}}
      sampler.denoise=a.denoise ?? 0.55
    } else { resize(n(xl?5:6),a,xl?8:16); n(xl?5:6).batch_size=a.batch_size ?? 1 }
  } else if (engine==='edit') {
    n(6).image=inputFile(a.image); n(10).prompt=a.prompt; n(11).prompt=a.negative_prompt ?? n(11).prompt
    a.ref_images?.forEach((file,i)=>{ n(10)['images.image_'+(i+1)]=n(11)['images.image_'+(i+1)]=addImage(w,50+i,file) })
    applySampler(n(12),a)
  } else if (engine==='inpaint') {
    n(3).image=inputFile(a.image); n(4).image=inputFile(a.mask); n(5).text=a.prompt
    n(6).text=a.negative_prompt ?? n(6).text; applySampler(n(9),a)
  } else if (engine==='cutout') {
    n(1).image=inputFile(a.image); n(2).refine_foreground=!!a.refine_foreground
  } else if (engine==='video') video(w,a)
  else if (engine==='voice') {
    const p=a.voice && preset(voices,a.voice)
    if (p && !p.design_instruct) throw Error('该音色只有参考记录，不能当作 VoiceDesign 指令')
    if (!p && !a.instruct) throw Error('请提供 instruct 或有设计指令的 voice')
    n(1).text=a.text; n(1).instruct=a.instruct ?? p.design_instruct
    n(1).language=a.language ?? n(1).language
    seed=a.seed ?? p?.design_seed ?? seed
  } else if (music.includes(engine)) {
    if (engine==='stable_audio3' && a.lyrics) throw Error('Stable Audio 3 模板没有歌词输入')
    for (const node of Object.values(w)) {
      const inputs=node.inputs
      for (const k of ['caption','tags','style']) if (k in inputs) inputs[k]=a.prompt
      if ('lyrics' in inputs) inputs.lyrics=a.lyrics || ''
      if ('language' in inputs && a.language) inputs.language=a.language
      for (const k of ['seconds','duration','max_duration']) if (typeof inputs[k]==='number' && a.seconds) inputs[k]=a.seconds
      if (node.class_type==='KSampler') applySampler(inputs,a)
    }
    if (engine==='stable_audio3') n(3).text=a.prompt
  }
  for (const {inputs} of Object.values(w)) for (const key of ['seed','noise_seed']) if (key in inputs) inputs[key]=seed
  return { workflow:w,strict,seed:engine==='cutout'?undefined:seed }
}

export function recipeTools(catalog,submit) {
  const make = (name,description,props,required,choose) => tool(name,description+'。dry_run=true 只校验，不提交。',props,required,async a=>{
    const engine=choose(a)
    if (a.backend==='tela') {
      if (a.use_vsa!==undefined) throw Error('use_vsa 仅适用于 ComfyUI 工作流')
      return (await loadLocalNative()).nativeRun('tela',engine==='video'?'video':'image',a)
    }
    if (['mode','use_spark','shift_video','shift_audio','cache'].some(k=>k in a)) throw Error('原生参数需要 backend=tela')
    const {workflow,strict,seed}=compose(engine,a)
    if (a.backend==='qwen3') {
      const {text,instruct,language}=workflow[1].inputs
      return (await loadLocalNative()).nativeRun('qwen3','audio',{text,instruct,language,seed,dry_run:a.dry_run})
    }
    const report=await validate(workflow,catalog,{template:true,strict})
    if (a.dry_run) return {engine,seed,...report,workflow}
    if (!report.valid) throw Error('未提交：'+report.issues.join('；'))
    const result=await submit({workflow},engine)
    return {...result,engine,seed,weights:report.weights}
  })
  const tela = hasLocalNative ? {backend:one('comfyui','tela'),cache:flag} : {}
  const localHint = hint => hasLocalNative ? '；'+hint : ''
  return [
    tool('comfy_list_workflows','离线列出模板和画风、音色，传 engine 查看 API 模板或 preset_id 查看预设。',
      {engine:one(...Object.keys(recipes)),preset_id:prompt},[],list),
    make('comfy_txt2img','文生图，auto 采用 MOSS。可选画风和采样参数',{...draw,engine:one('auto',...t2i),batch_size:int(1,8)},['prompt'],a=>!a.engine||a.engine==='auto'?'moss':a.engine),
    make('comfy_minimax_image','MiniMax H3 文生图或多图参考'+localHint('backend=tela 走原生引擎'),{...sampling,...size,quality:one('fast','high'),ref_images:refs,...tela},['prompt'],()=> 'minimax'),
    make('comfy_img2img','按输入图尺寸重绘，denoise 控制变化程度',{...sampling,...negative,image,engine:one('moss','illustrious','krea2'),denoise:num(0,1),style:prompt},['image','prompt'],a=>a.engine||'moss'),
    make('comfy_edit','MOSS 图像指令编辑，自动加载编辑 LoRA',{...sampling,...negative,image,ref_images:refs},['image','prompt'],()=> 'edit'),
    make('comfy_inpaint_diff','遮罩局部重绘，红通道白色区域重绘',{...sampling,...negative,image,mask:image,denoise:num(0,1)},['image','mask','prompt'],()=> 'inpaint'),
    make('comfy_cutout_rgba','RMBG-1.4 抠图，使用前确认节点资源已安装',{...common,image,refine_foreground:flag},['image'],()=> 'cutout'),
    make('comfy_minimax_video','MiniMax H3 文生视频、参考图或首尾帧，可锁定音频'+localHint('backend=tela 走原生引擎，原生帧数向下对齐到 4n+1'),{
      ...common,...size,prompt,steps:sampling.steps,seed:sampling.seed,frames:int(5,362),ref_images:refs,first_frame:image,last_frame:image,lock_audio:prompt,use_vsa:flag,
      ...(hasLocalNative && {...tela,mode:one('i2v_turbo','fl2va'),use_spark:flag,shift_video:num(0,100),shift_audio:num(0,100)})},['prompt'],()=> 'video'),
    make('comfy_music','音乐工作流，默认 MiniMax Music 3',{...sampling,engine:one(...music),seconds:int(1,300),lyrics:text,language:prompt},['prompt'],a=>a.engine||'minimax3'),
    make('comfy_voice_design','Qwen3 声音设计，提供 instruct 或有设计指令的音色 ID'+localHint('backend=qwen3 使用 Forge 独立 worker'),{
      ...common,text:prompt,voice:prompt,instruct:prompt,language:prompt,seed:int(0,2147483647),...(hasLocalNative && {backend:one('comfyui','qwen3')})},['text'],()=> 'voice')
  ]
}
