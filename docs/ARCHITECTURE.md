# Forge 调用链与测试

[构建、同步与生效范围](../README.md) · 下文 `.jsx` 在 `src/`，后端文件和测试在 `backend/`。单测用 `node --test backend/文件名.test.cjs`，冒烟脚本直接用 `node` 运行。

- **请求**　`window.forge.call` → 根目录 `preload.cjs` → `desktop.cjs` 的 `forge-call`。主进程直接处理窗口、离线历史和面板等请求。
- **后台**　`client.cjs` 经命名管道连接或启动 `daemon.cjs`，`call` 按方法名分发。事件经 `broadcast` → `forge-event` → `window.forge.on` 返回。
- **重启后仍是旧代码**　对照 `ProcessControls.jsx` 和 `desktop.cjs` 的 `desktopAction`。完整重启和正式版安装更新会在重启前请求后台 `shutdown`。查 `desktop-plan.test.cjs`、`broker-shutdown.test.cjs`。
- **版本更新**　设置中的 `ClientUpdate.jsx` 经主进程请求 `client-update.cjs`。`update-fetch.cjs` 验证完整包清单和针对当前版本的增量清单。`update-delta.cjs` 在独立目录重建目标树，校验签名对应的目录摘要。完整包和增量包都经过 `update-unpack.cjs` 的入口与引擎检查，空闲后交给 `update-install.cjs`。`update-helper.cjs` 等旧进程退出后替换程序目录，保留上一版，等待新版窗口确认。开发版只保存完整包。

## 会话

- **打开与切换**　`main.jsx` 的 `ChatHost` → `src/chatCache.mjs` 的 `connect`。离线读 `offlineHistory`，在线走 `desktop.cjs` 的 `connectSession` → `omp.cjs` 的 `connect` → `Worker.snapshot`。`id` 用于复用进程，`sid` 标识持久会话。查 `chat-cache.test.cjs`。
- **发送与回显**　`Chat.jsx` 的 `sendPrompt` 先显示本地消息，离线时等待连接，再发 `rpc(prompt)` → `Worker.rpc` → `dispatch` → `send`。OMP 帧从 `Worker.receive` 回到 `Chat.jsx` 的 `receive`。检查回显合并、失败恢复草稿及 `src/useTimelineWindow.js` 的滚动跟随。查 `send-latency-ui-smoke.cjs`、`session-events.test.cjs`。
- **历史断层**　`history-pages.cjs` 的 `prepare` 处理在线快照，`offline` 读离线历史。`src/historyPages.mjs` 的 `attachHistory` 按需请求 `historyPage`。在线分页不可用时看 `history.cjs` 的 `displayHistory`。查 `history-pages.test.cjs`。
- **回退与分支**　`src/chatRewind.mjs` 的 `rewindChat` → `omp.cjs` 的 `Worker.rewind`。恢复文件还经过 `rewind.cjs` 的 `plan`。查 `chat-rewind.test.cjs`、`rewind.test.cjs`。
- **从历史续聊**　`archive-sources.cjs` 检测本机来源，`hermes-history.cjs` 在工作线程中只读查询 Hermes。`ContinueDialog.jsx` → `continueArchive` → `archive-copy.cjs` 的 `copyArchive` → `continue-history.cjs` 的 `buildContinuation`、`createForgeConversation`。按目标树节点新建会话，保留 Forge、原版 OMP、Antigravity 或 Hermes 原件。查 `continue-history.test.cjs`、`archive-copy.test.cjs`、`hermes-ui-smoke.cjs`。
- **跨会话联系**　`forge-chat.ts` 注册 `forge_chat`，经 `forge-jobs.ts`、`job-bridge.cjs` 交给 `chat.cjs` 的 `createChat` 处理请求、历史和回执。查 `chat.test.cjs`。

## P0

- **压缩提示**　`forge-compaction.ts` 的 `session_before_compact` 为本地 `context-full` 准备基线和 `summaryBudget`，`session.compacting` 调用 `compaction-prompt.ts` 的 `buildCompactionPrompt`。集成验证见 `compaction-smoke.cjs`。
- **约束漏项或被改写**　`inspectBranch` 沿当前分支逐代调用 `reconcile`，按编号和用户原文核对变更。增量摘要省略的旧项继续继承。`session_compact` 做校验，`context` 用 `projectMemory`、`guardedSummary` 的结果替换上下文副本，保留原日志。查 `forge-compaction.test.cjs`。
- **校验提示与后续决定**　句尾中文冒号、句号的差异沿用原文。格式异常留在原日志和 `/forge-p0 详情`，不再抄进后续摘要。完整增量摘要按编号隔离异常执行记录。用户后续更改决定时，可按提示的轮次用 `forge_recall turn` 核对原话。相关话题只作回查线索，不授予权限，也不会自动撤销其他限制。
- **旧会话持续增长**　查看最新软压缩的 `preserveData.forgeCompaction.version`。OMP 19.6 会把旧字段合并回结果，`session_before_compact` 只剔除本次请求继承的 Forge 旧字段。检查旧版升级后能否写入第 2 版并保留其他扩展的数据。编号上限包含已归档和撤销的历史编号。
- **冷档缺失**　`summary-memory.ts` 的 `updateMemory` 按容量、执行依据和近期记录筛选较早的单次交付。`materialize` 经 `milestone-store.ts` 读写校验。私有 `home/.omp/agent/forge-milestones/<会话 ID>/` 下的冷档可从当前分支重建，归档失败时保留原文。查 `summary-memory.test.cjs`、`milestone-store.test.cjs`。
- **回查**　用 `/forge-p0` 看常驻和冷档计数，`/forge-p0 详情`、`/forge-p0 冷档` 查当前分支。`forge_recall` 的 `milestone` 按编号查完整常驻或冷记录，关键词和 `*` 只查冷档。用 `query` 和 `turn` 核对原始发言。查 `forge-recall.test.cjs`、`recall-smoke.cjs`。
- **压缩后注入用户原话**　在「设置 → 配置与插件 → 全局 → 模型与上下文」设置，默认关闭。新对话和未单独设置的旧分支在下次本地软压缩时读取全局值。`/forge-p0 原文` 查看当前分支设置和来源，`/forge-p0 原文 on` 或 `/forge-p0 原文 off` 固定本分支选择，`/forge-p0 原文 default` 恢复跟随全局。开启时，近期完整对话和工具结果与较早原话共用原有保留预算。优先保留用户发言和短追问所指的回复，长引用可能节选。按摘录中的编号用 `forge_recall turn` 回查。切换不会改写已有摘要或关闭 P0 保护。
- **查看压缩后的上下文**　展开压缩卡片，默认显示「压缩摘要」。切换到「完整上下文」可分类或按原始顺序检查压缩后首次主模型请求，支持搜索和复制。快照取自 FOMP 发送前，后续供应商适配或网关改写可能改变内容。历史原话放在 `<historical_excerpts>` 内，沿用中文轮次和角色标识，不构成新授权。没有快照的旧记录可在会话已连接、保留计划可用时按原预算和当前分词规则重建摘录，重建结果不代表当时完整请求。查看不会主动连接模型。
- **压缩期间发送卡住**　查 `compact-queue.cjs` 的 `intercept`、`flush` 和 `compact-queue.test.cjs`。压缩进度与重连记录见 `compactions.cjs` 的 `observe`、`remember` 和 `session-events.test.cjs`。

## 存储

- **主库在哪里**　独立版 `daemon.cjs` 启动 `conversation-sync.cjs` 单写线程。`conversation-primary.cjs` 的 `openPrimary` 首次校验并导入私有 `home/.omp/agent/sessions/`，冻结旧原件。持久副本在 `data/conversations.sqlite`。外部原版 OMP 历史另由 `legacy-history.cjs` 只读打开。
- **为什么还有 JSONL**　`omp.cjs` 的 `Worker.start` 先检查租约，再由 `checkout` 将已有会话展开到 `data/runtime/sessions/`。`checkpoint` → `conversation-index.cjs` 的 `NativeIndex.sync`、`commitFile` → `conversation-store.cjs` 的 `ConversationStore` 写回主库。
- **附件或侧文件缺失**　`commitFile` 调 `conversation-bundle.cjs` 的 `captureJournal` 收集关联文件，`conversation-journal.cjs` 的 `inspectJournal` 校验日志。查 `conversation-sync.test.cjs`。
- **冷恢复慢**　`conversation-primary.cjs` 的 `checkout` 验证数据块与完整文件，`restoreSidecars` 并行展开附属文件，最后发布主日志。用 `node tools/session-lab/fixtures/many-files.cjs` 分开测量首次导入、恢复、写回、回收和再次打开。样本由脚本合成。
- **回收或恢复异常**　`reclaim` 在写回成功并排除占用后调用 `retire` 回收工作副本。命令行 `tools/engine/fomp.cjs` 用 `nativeHistoryOpen`、`nativeHistoryClose` 通知后台。查 `conversation-primary.test.cjs`、`conversation-sync.test.cjs`。
- **列表与正文不一致**　`history.cjs` 的 `createProjectIndex` 合并活动日志与 SQL 目录，同一 `sid` 优先活动日志。`sql-history-reader.cjs` 的 `withHistoryFile` 校验 SQL 快照，过期时从工作文件重读。查 `primary-history.test.cjs`、`sql-history-reader.test.cjs`。

## 树配置

- **移动后目录没变**　`Sidebar.jsx`、`ProjectDialog.jsx` → `scopes.cjs` 的 `projectTree`、`projectEdit` → `editTree`。`scopes.json` 记录节点和会话归属。树内移动只改归属，新会话从 `treeSnapshot` 取最近的工作目录。查 `project-tree.test.cjs`、`sidebar-sort.test.cjs`。
- **哪层设置生效**　`ScopeSettings.jsx` → `scopeGet`、`scopePreview`、`scopeUpdate`。`layers` 按全局 → 祖先 → 当前项目 → 会话合并，未入树时按 `cwd` 查项目层。`omp.cjs` 的 `launchOptions` 用 `resolve`、`args` 生成启动参数。继承用例见 `project-tree.test.cjs`。

## 插件

- **同名插件选错**　`PluginManager.jsx` → `plugins.cjs` 的 `pluginCatalog` → `plugin-catalog.cjs` 的 `pluginScope`、`selectPlugins`。独立版依次看显式路径、`data/plugins/` 安装副本、包内 `plugins/`。引用保留原路径，安装走 `plugin-install.cjs` 的 `installCopy`。查 `plugin-install.test.cjs`、`plugin-uninstall.test.cjs`。
- **工具缺失**　`launchOptions` → `plugins.cjs` 的 `workerOptions`，按 AI 授权及 `plugin-paths.cjs` 生成启动配置。`pluginReload` 释放空闲 Worker 并广播重连。查 `plugin-paths.test.cjs`、`forge-packages.test.cjs`。
- **面板缺失**　面板授权与 AI 授权分开。`PluginPanels.jsx` 从 `sidecars.cjs` 取清单，动态面板经 `panelStart` → `panel-host.cjs` 的 `start` → `panel-worker.mjs`。查 `plugin-inheritance-smoke.cjs`、`comfy-monitor.test.cjs`。
- **内置扩展和命令行**　桌面端和 `fomp.cmd` 通过 `engine.cjs` 初始化独立配置。`omp-resources.cjs` 管理随包提供的扩展与词典，`ompResourceMigration` 处理可选安装。欢迎页和设置中的 `CommandRegistration.jsx` 调用 `command-registration.cjs`，只管理当前用户的命令入口。
- **分享配置**　全局「模板与迁移」下的 `ProfileShare.jsx` 调用桌面 `profileShare`，由 `profile-share.cjs` 预览、筛选、导出或导入。导入扩展和技能时核查代码授权、冲突与备份。
- **会话备忘录**　`ForgeMemo.jsx` → `memoRead`、`memoSave` → `plugins/conversation-memo/index.cjs` 的 `execute`。按会话保存到 `data/conversation-memo/`。查 `memo.test.cjs`。

## Fuse

- **配置与角色**　`FuseSettings.jsx` → `fuse.cjs` 的 `fuseSettings`。`scopeKeys` 取项目链，`fuse-layers.mjs` 的 `mergeFuse` 合并字段，`fuse-roles.cjs` 的 `assignment` 解析职责。配置写入 `fuse-settings.json`。查 `fuse-roles.test.cjs`、`project-tree.test.cjs`。
- **派单与停止**　`FuseShelf.jsx` 调 `fuseControl`，模型从 `forge-fuse.ts` 经 `forge-jobs.ts`、`job-bridge.cjs` 到 `fuseRequest`。两路汇入 `control`，一级经 `start`、`open` 启动二级会话，三级任务查 `authorize`、`reserve`，停止查 `fuse-workers.cjs` 的 `cancelWorkers`。
- **迟迟未上报**　`observe` → `settled` 核对作业和三级状态，`complete` 交给 `fuse-outbox.cjs` 的 `enqueue`、`flush`，按票据确认和重试。任务记录在 `fuse-tasks.json`。查 `fuse.test.cjs`、`fuse-smoke.cjs`、`fuse-ui-smoke.cjs`。
