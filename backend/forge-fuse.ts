import { fixedLevels } from './effort.mjs'
const parallel='开始时、每批结果返回后和收尾前，重新检查剩余工作。能独立推进且值得并行的，主动同时派给多个子代理，腾出名额就按需补派。别在首批结束后独自串行处理大段实现、验证或修复。明确各自的文件边界、接口和验收条件，自己同步推进无冲突的工作。简单问题、强依赖、写冲突或协作成本更高时不拆，勿为凑数、分类或重复验证增加调用。'

function guide(policy,captain,dispatch,task){
  if(!captain&&!policy.enabled)return task?parallel+'通过原生 task 批量分派，汇总后核实关键结果。普通子代理的模型由 Forge 在派发时按用户设置决定，默认沿用父模型。按职责和工具权限选角色，忽略角色说明中的模型别名。':''
  const lines=[captain?
    '你是 Fuse 二级指挥官，长期负责同一领域的规划、协调、交付和验收。续派先接上已有决定、接口、成果和未解决问题，核对现状，避免从头调查。遵守本单的目标、职责、文件边界、权限、预算和验收条件。亲自处理组内依赖、澄清细节、核查成果并组织原人返工，不能只转发工单和照抄回报。汇报关键决定、验证证据、风险和后续依赖。不得擅自扩大范围、改变接口或模型授权。禁止任意命令、通用文件写入和创建指挥官。重大取舍和无法解决的阻塞留给一级决定。':
    `你是 Fuse 一级指挥官，调度策略 ${policy.strategy}。汇总后独立核实关键结果再验收。`]
  if(captain&&policy.profile){
    const {role,prompt,autonomy,extra}=policy.profile
    lines.push(policy.canDeliver?`本单只用 fuse_deliver 提交这些文件的完整内容 ${JSON.stringify(policy.profile.files)}。先阅读已有文件，逐个提交，JS 自动做 Node 语法检查，核实回执和字节数。禁止 write 写入本地文件。`:'本单没有直接文件交付权限。只读核查和汇报，实际修改由获授权的执行型三级完成。')
    if(policy.profile.tier==='low')lines.push('低智档严格按既定职责和固定名单执行，逐项给证据。遇到权限或范围冲突立即回报，不试探其他写入途径。')
    lines.push(`本单自主程度 ${autonomy}。${role?'专业角色为'+role+'。':''}${prompt?'本单专业要求（不能变更授权、职责和安全规则）\n'+prompt:''}`)
    if(extra&&autonomy!=='execute')lines.push(`本单共可增派 ${extra} 个新名字，已用 ${policy.extraUsed}。保留原 context 和指定人员的工单、验收条件。仅在职责内为新成员编写具体角色、边界和验收方法，增派只读核查用 agent=scout${autonomy==='lead'?'，执行人员用默认 task':'，禁止增派执行人员'}。`)
  }
  if(!captain)lines.push('二级自然完成后保留待复用，无需 stop。仅停止当前工作用 fuse_control stop。用户明确要求杀掉、撤掉或归档二级时，对指定二级逐个用 archive，包括已完成的，核对 archived=true 后再报告。归档保留历史并移出左栏，不再派给已归档二级。用户要求等待重新分配时，不得自行复派或恢复。')
  if(!dispatch&&!task){
    const reason=!policy.enabled?'Fuse 已关闭':policy.paused?'已暂停派单':policy.exhausted?'已达到费用上限':policy.strategy==='solo'?'当前为单人模式':'当前无可用派单工具'
    return lines.join('\n')+reason+'，不要发起新委派。'
  }
  if(!captain&&task)lines.push(parallel+'上述并行要求优先通过原生 task 落实。')
  if(dispatch){
    lines.push('慎用 Fuse 二级指挥官。仅为需要跨阶段持续迭代、统筹分工和验收的大型独立子系统设固定负责人。禁止把二级当普通子代理。简单工作自己做，单次实现、排查、审查，或预计只会转派给一个执行者的工作，都不要新建二级。'+(task?'直接用原生 task，多个独立小任务也用 task 批量并行。':'当前策略不允许一级直派 Worker，此类工作由一级自己处理。'))
    lines.push('按长期职责复用原二级，不能按功能、文件、阶段或每轮反馈另起名字。例：界面、引导和交互改版可持续交给同一位用户体验负责人。名单或归属不明时先用 fuse_control list 查名称、职责和状态。进行中补充要求用 steer，已完成后有新目标用原 name 调 fuse_dispatch 下新工单，只有继续中断、失败或已取消的原单才用 resume。')
    lines.push(policy.strategy==='single'?'同时最多一位二级。':'只有多个大型领域确需分别长期负责时才并行派给不同二级。并发上限不是人数目标。')
  }
  if(policy.tiers)lines.push(`全局模型档位：高智 ${policy.tiers.high||'未配置'}，低智 ${policy.tiers.low||'未配置'}。复杂推理、架构、跨文件实现和关键审查优先 high。明确的单文件实现、检索和批量工作优先 low。${dispatch?'一级请为每个二级及 plan.tasks 中每个三级分别选择 tier=high 或 low，不同时传 model。':''}低智二级仅固定名单 execute，不增派。低智三级严格执行 strict。高智可在用户上限内自行安排实现与验证，权限仍须逐单授予。`)
  if(dispatch){
    lines.push('先确定交付方式 delivery，再写工单。report 只交付报告或代码文本，不得要求二级落盘或运行命令。report 和 files 只允许空名单或只读 scout，增派只读人员用 manage。files 由二级用 fuse_deliver 直接交付，files 数组逐一列出已有目录中的项目相对文件路径，所有列出的文件都必须交付。高智上限 16，其他单文件，每个 UTF-8 文本最多 2 MiB，JS/MJS/CJS 自动检查语法。workers 交给三级修改或运行测试，plan.tasks 至少指定一个执行 task。任何二级均无通用 Bash、edit 和文件 write；需要其他命令时由一级亲自验证或安排执行型三级。禁止同时要求无授权二级写文件、运行命令又不派三级。')
    lines.push(`每张工单由你根据实际任务、风险和模型能力决定人员与权限。默认主动编写本单的 role（专业名称）和 rolePrompt（专业视角、判断标准、交付证据），不要求用户先建模板。二级和 plan.tasks 每位三级分别填写；预设可用 preset 按名称引用并补充 rolePrompt，临时角色不写回预设。未引用预设时省略 preset。未授权自主增派时省略 autonomy 和 extraWorkers。level 只表示思考强度，沿用默认时省略。参数校验失败时先核对并纠正报错字段，不得原样重复派单。角色不授予工具或更大权限。可用预设名称 ${JSON.stringify(policy.presets)}。`)
    lines.push(`默认模型为二级 ${policy.captainModel||'OMP 默认'}、三级 ${policy.workerModel||'OMP 默认'}。按任务从用户授权模型池选用合适模型，职责不随模型自动升级。二级 autonomy 可选 ${policy.captainOptions.join('/')}。execute 仅固定工单，manage 可增派只读核查，lead 还可增派执行人员。需增派时显式给出 extraWorkers 数量（本单累计，最多 ${policy.maxPerCaptain}），省略为零。三级 autonomy 可选 ${policy.workerOptions.join('/')}，strict 严格执行，implement 自主实现，own 独立负责。选满足任务的最低充分权限。`)
    lines.push('一级负责整体设计、跨组接口和最终验收。task 写清本阶段目标、目录、依赖、优先级、权限、禁止事项、失败退出条件和交付证据。plan.context 写共同约束，plan.tasks 逐人给出唯一 name、solutionSpace 和 task，明确文件边界、接口、验证方法及通过条件。无需三级时 tasks 传空数组，不为凑人数拆单。二级在授权内安排执行批次、协调依赖、纠偏、停止拖延的三级并复用原人返工。派单回执只表示受理，汇报会自动唤醒你。根据验收证据核查关键差异和异常，避免逐个重读三级全过程。不要轮询。')
    lines.push('给 plan.tasks 的成员选择工具范围，纯调查用 agent=scout 只读核查，需要修改时用默认 task。二级必须保留指定的 agent。'+
      (policy.pool.length?'未用 tier 时，可在三级 task 正文最开头写 [fuse-model:provider/id]。同一二级名下混用多个执行模型时，若续办模型不匹配，须保留原工单按原档补派。':'')+
      (policy.workerLevel==='delegate'?'在每位三级的 task 正文开头用 [fuse-level:high] 这样的标记指定思考强度。':''))
    if(policy.maxCaptains)lines.push(`二级并发上限 ${policy.strategy==='single'?1:policy.maxCaptains}。`)
    if(policy.captainLevel==='delegate')lines.push('用 fuse_dispatch 的 level 参数为每位二级指定思考强度。')
  }
  if(task){
    lines.push(captain?'用原生 task 派给三级，三级不得再派单。有一级工单时保留原 context、name、solutionSpace 和任务正文，可在 context 或 task 末尾另起一行追加纠正说明。未授权增派时只用原名单，空名单不派。独立工作并行，依赖项按顺序。已有成果先核实，复用同名三级续做或修正，禁止重复已完成的操作、并发写同一文件或无进展反复重试。':
      dispatch?'一级直派普通子代理用原生 task。':'仅通过原生 task 直接分派，不创建二级。')
    if(captain&&policy.maxPerCaptain)lines.push(`本组 Worker 并发上限 ${policy.maxPerCaptain}。`)
    if(policy.workerLevel==='delegate')lines.push('在 task 正文开头用 [fuse-level:high] 这样的标记指定 Worker 思考强度。保留一级工单已有的标记和原文。')
  }
  if(policy.maxWorkers)lines.push(`全会话 Worker 并发上限 ${policy.maxWorkers}。`)
  if(policy.pool.length)lines.push(`默认沿用用户配置，另选模型仅限授权池 ${policy.pool.join(', ')}。`+
    (dispatch?'通过 fuse_dispatch 的 model 参数选二级模型。':'')+(task?'在 task 任务正文开头用 [fuse-model:provider/id] 选 Worker 模型。':''))
  if((dispatch&&policy.captainLevel==='delegate')||((dispatch||task)&&policy.workerLevel==='delegate'))lines.push(`上级指定思考强度时，按任务直接选模型支持的固定档位 ${fixedLevels.join('/')}。禁止指定 auto。漏填时优先使用 medium，不调用模型判断强度。`)
  return lines.join('\n')
}

// The daemon derives the caller from its private per-session pipe. Model input
// never selects a parent session, working directory or permissions.
export function registerFuse(pi,request,effort){
  const captain=process.env.FORGE_FUSE_CAPTAIN==='1'
  const safe:Record<string,true>={read:true,find:true,glob:true,grep:true,todo:true,task:true,wait:true,search:true,web_search:true,fuse_cancel_worker:true,fuse_workers:true,write:true}
  const z=pi.zod
  let policy
  const choices=new Map<string,{model?:string,level?:string}>()
  const tools=['fuse_dispatch','fuse_control']
  let available:string[]=[]
  if(captain){
    pi.registerTool({name:'fuse_deliver',label:'交付指定文件',description:'只提交一级本单批准的单个项目相对路径及完整 UTF-8 内容。JS/MJS/CJS 写入前自动检查语法。',parameters:z.object({path:z.string(),content:z.string()}),
      async execute(_id,input,signal,_update,ctx){
        signal?.throwIfAborted()
        if(ctx.agent.kind!=='main'||!policy?.canDeliver)throw Error('本单未获文件交付授权')
        const result=await request(ctx,{action:'deliver',ticket:policy.ticket,path:input.path,content:input.content})
        return {content:[{type:'text',text:JSON.stringify(result)}],details:result}
      }})
    pi.registerTool({name:'fuse_workers',label:'本组进度与引导',description:'查看本组运行中的三级和后台作业数，或向指定运行中三级发送纠正说明。',parameters:z.object({action:z.enum(['list','steer']),subagentId:z.string().optional(),message:z.string().optional()}),
      async execute(_id,input,signal,_update,ctx){
        signal?.throwIfAborted()
        if(ctx.agent.kind!=='main')throw Error('只有所属二级能管理本组三级')
        const result=await request(ctx,{...input,action:input.action==='list'?'workerStatus':'steerWorker'})
        return {content:[{type:'text',text:JSON.stringify(result??{ok:true})}],details:result}
      }})
    pi.registerTool({name:'fuse_cancel_worker',label:'停止本组三级',description:'停止本组指定的运行中三级任务，按 OMP 实时名单核实结果。',parameters:z.object({subagentId:z.string()}),
      async execute(_id,input,signal,_update,ctx){
        signal?.throwIfAborted()
        if(ctx.agent.kind!=='main')throw Error('只有所属二级可停止本组三级')
        const result=await request(ctx,{action:'cancelWorker',subagentId:input.subagentId})
        return {content:[{type:'text',text:JSON.stringify(result)}],details:result}
      }})
    pi.on('session_start',async(_event,ctx)=>{
      const current=pi.getActiveTools()
      if(ctx.agent.kind==='main')available=current.filter(name=>name==='fuse_deliver')
      await pi.setActiveTools(current.filter(name=>name!=='fuse_deliver'&&(ctx.agent.kind==='main'||!['fuse_cancel_worker','fuse_workers'].includes(name))))
    })
  }else{
    // OMP command mode initially advertises extension tools as shell commands.
    // Start hidden, then activate only the permitted functions for this turn.
    pi.on('session_start',async(_event,ctx)=>{
      const current=pi.getActiveTools()
      if(ctx.agent.kind==='main')available=current.filter(name=>tools.includes(name))
      const next=current.filter(name=>!tools.includes(name))
      if(next.length!==current.length)await pi.setActiveTools(next)
    })
    const run=async(ctx,payload)=>{
      if(ctx.agent.kind!=='main')throw Error('只有一级能向二级派单')
      const result=await request(ctx,payload)
      return {content:[{type:'text',text:JSON.stringify(result??{ok:true})}],details:result}
    }
    const roleFields={tier:z.enum(['high','low']).optional(),role:z.string().optional(),rolePrompt:z.string().optional(),preset:z.string().optional()}
    const plan=z.object({context:z.string(),tasks:z.array(z.object({name:z.string(),solutionSpace:z.string(),task:z.string(),agent:z.enum(['scout','task']).optional(),...roleFields,autonomy:z.enum(['strict','implement','own']).optional()}))})
    const level=z.enum(fixedLevels).optional()
    pi.registerTool({name:tools[0],label:'Fuse 派单',description:'只给大型长期工作派固定二级。按职责复用原 name，不为一次性任务或单人转派新建二级。一级为每位二级和三级选 tier 高智 high 或低智 low。delivery 必填，report 仅报告，files 由二级写指定 files 并自动检查 JS，workers 须有执行型三级。二级没有通用 Shell。level 仅表示思考强度。',parameters:z.object({name:z.string(),task:z.string(),plan,...roleFields,delivery:z.enum(['report','files','workers']),files:z.array(z.string()).optional(),autonomy:z.enum(['execute','manage','lead']).optional(),extraWorkers:z.number().int().optional(),model:z.string().optional(),level}),
      async execute(_id,input,signal,_update,ctx){signal?.throwIfAborted();return run(ctx,{...input,action:'dispatch'})}})
    pi.registerTool({name:tools[1],label:'Fuse 管理',description:'list 查二级职责、状态和归档标志。steer 引导在办任务。stop 停止本单并保留待用。resume 仅续办中断、失败或已取消的原单。用户明确要求杀掉或归档二级才用 archive，停止后移入已归档，不删除历史。',parameters:z.object({action:z.enum(['list','steer','stop','resume','archive']),name:z.string().optional(),message:z.string().optional()}),
      async execute(_id,input,signal,_update,ctx){signal?.throwIfAborted();return run(ctx,input)}})
  }
  pi.on('before_agent_start',async(event,ctx)=>{
    if(ctx.agent.kind!=='main')return
    policy=await request(ctx,{action:'policy'})
    const open=policy.enabled&&!policy.paused&&!policy.exhausted
    const allow=open&&!captain&&!['solo','direct'].includes(policy.strategy)
    const current=pi.getActiveTools()
    const manage=policy.enabled&&!captain
    const permitted=name=>name==='fuse_control'?manage:allow
    const next=captain?current.filter(name=>Object.hasOwn(safe,name)):current.filter(name=>!tools.includes(name)||permitted(name))
    if(manage)for(const name of available)if(permitted(name)&&!next.includes(name))next.push(name)
    if(captain&&policy.canDeliver&&available.includes('fuse_deliver'))next.push('fuse_deliver')
    if(current.length!==next.length||next.some((name,i)=>current[i]!==name))await pi.setActiveTools(next)
    const task=next.includes('task')&&(captain?open&&!['solo','direct'].includes(policy.strategy):!policy.enabled||open&&['direct','auto'].includes(policy.strategy))
    const instructions=guide(policy,captain,allow&&next.includes('fuse_dispatch'),task)+(captain?'\n用 wait 等待工作。遇到偏离、失败或长期无进展时用 fuse_workers 查本组状态或引导，必要时自主用 fuse_cancel_worker 停止本组仍运行的三级。停止保留历史。确认退出后，优先用 write 向 agent://原ID 发送续办要求，复用原会话。write 仅限此用途，禁止写文件。若 OMP 无法恢复，可在原工单追加说明后用 task 补派。区分正常长任务和停滞，禁止仅因耗时就停止。仅在本组运行中三级为零、后台作业全部结束并核实结果后提交最终报告。写全交付、路径、验证结果、纠偏与停止原因、风险和未完成项，未经实测不得宣称通过。':'')
    if(instructions)return {systemPrompt:event.systemPrompt+'\n\n'+instructions}
  })
  pi.on('tool_call',async(e,ctx)=>{
    if(ctx.agent.kind!=='main')return
    if(captain&&e.toolName==='fuse_deliver'&&policy?.canDeliver)return
    if(captain&&!Object.hasOwn(safe,e.toolName))return {block:true,reason:'本单工具未授权，请遵照交付方式或向一级报告。'}
    if(captain&&e.toolName==='write'){
      const match=/^agent:\/\/([A-Z][A-Za-z0-9]*(?:-\d+)?)$/.exec(e.input?.path)
      if(!match||typeof e.input.content!=='string'||!e.input.content.trim())return {block:true,reason:'二级只能向已结束的本组三级发送续办要求'}
      try{await request(ctx,{action:'reuseWorker',subagentId:match[1],call:e.toolCallId})}
      catch(error){return {block:true,reason:error.message}}
    }
    if(e.toolName==='task'&&!captain&&!policy?.enabled){
      // FOMP applies the task's effort after the spawn hook's model suffix.
      // Leave native effort intact only for a fixed model with no Forge level.
      const items=e.input?.tasks
      if(!e.input?.effort&&!items?.some(item=>item.effort))return
      const current=await request(ctx,{action:'policy',forSpawn:true})
      if(current.enabled||current.subagentModel!=='parent'&&!current.subagentThinkingLevel)return
      const {effort:ignored,...input}=e.input
      if(items)input.tasks=items.map(({effort,...item})=>item)
      return {input}
    }
    if(e.toolName==='task'&&(captain||policy?.enabled)){
      // Native task.effort takes precedence over the spawn hook's model suffix.
      let input=e.input
      if(policy?.workerLevel==='delegate'&&(input.effort||input.tasks?.some(item=>item.effort))){
        const {effort,...rest}=input
        if(rest.tasks)rest.tasks=rest.tasks.map(({effort,...item})=>item)
        input=rest
      }
      let assigned
      if(captain&&policy?.planned){
        try{assigned=await request(ctx,{action:'authorizeBatch',call:e.toolCallId,batch:input})}
        catch(error){return {block:true,reason:error.message+'。在授权内修正，无法继续时先收尾本组。'}}
      }
      const items=assigned?.tasks||input.tasks||[input]
      for(const [i,item] of items.entries()){
        const prefix=/^(?:\[fuse-(?:model|level):[^\]\s]+\]\s*){1,2}/.exec(item?.task||'')?.[0]
        if(prefix)choices.set(e.toolCallId+':'+i,{
          model:/\[fuse-model:([^\]\s]+)\]/.exec(prefix)?.[1],level:/\[fuse-level:([^\]\s]+)\]/.exec(prefix)?.[1]
        })
      }
      if(assigned?.tasks)return {input:{...input,tasks:items}}
      if(policy?.tiers?.low&&Array.isArray(input.tasks)){
        const tasks=items.map((item,i)=>{
          const model=choices.get(e.toolCallId+':'+i)?.model||policy.workerModel
          return model==='low'||model===policy.tiers.low?{...item,task:item.task+'\n严格执行既定方案，需改变方案时交回一级。不得扩大范围或继续派单。'}:item
        })
        return {input:{...input,tasks}}
      }
      if(input!==e.input)return {input}
    }
  })
  if(captain)pi.on('tool_result',async(e,ctx)=>{
    if(ctx.agent.kind!=='main'||e.toolName!=='write'||!e.isError)return
    const id=/^agent:\/\/([A-Z][A-Za-z0-9]*(?:-\d+)?)$/.exec(e.input?.path)?.[1]
    if(id)await request(ctx,{action:'reuseFailed',subagentId:id,call:e.toolCallId})
  })
  pi.on('before_subagent_spawn',async(e,ctx)=>{
    if(ctx.agent.kind!=='main')return {block:true,reason:'Worker 不允许继续派单'}
    try{
      const base=ctx.model?.provider&&ctx.model?.id?ctx.model.provider+'/'+ctx.model.id:undefined
      if(!policy?.enabled&&!captain){
        // This hook also runs on background wakes without before_agent_start.
        const current=await request(ctx,{action:'policy',forSpawn:true})
        if(!current.enabled){
          const model=current.subagentModel??'parent'
          if(model==='parent'){
            if(!base)return {block:true,reason:'当前父对话没有可用的模型，请先选择模型'}
            const level=effort.selection(ctx)??(ctx.model.reasoning?pi.getThinkingLevel():undefined)
            return {model:await effort.spawn(ctx,e,base,level,{ordinary:true}),note:'沿用父模型'}
          }
          if(current.subagentThinkingLevel){
            return {model:await effort.spawn(ctx,e,model,current.subagentThinkingLevel,{ordinary:true}),note:'普通子代理模型与思考强度设置'}
          }
          if(!ctx.modelRegistry.getAvailable().some(m=>`${m.provider}/${m.id}`===model)){
            return {block:true,reason:`普通子代理模型 ${model} 不可用，请在「模型与上下文」中重新选择或沿用父模型`}
          }
          return {model,note:'普通子代理模型设置'}
        }
      }
      const key=e.parentToolCallId+':'+(e.itemIndex??0),choice=choices.get(key)
      choices.delete(key)
      const res=await request(ctx,{action:'reserve',...choice,base,call:e.parentToolCallId,index:e.itemIndex??0})
      if(res?.model){
        try{return {model:await effort.spawn(ctx,e,res.model,res.level),note:'Fuse Worker 配置'}}
        catch(error){
          await request(ctx,{action:'releaseSpawn',call:e.parentToolCallId,index:e.itemIndex??0})
          throw error
        }
      }
    }catch(e){return {block:true,reason:e.message}}
  })
}
