# Forge 调用链与测试

[构建、同步与生效范围](../README.md) · 下文 `.jsx` 在 `src/`，后端文件和测试在 `backend/`。单测用 `node --test backend/文件名.test.cjs`，冒烟脚本直接用 `node` 运行。

- **请求**　`window.forge.call` → 根目录 `preload.cjs` → `desktop.cjs` 的 `forge-call`。主进程直接处理窗口、离线历史和面板等请求。
- **后台**　`client.cjs` 经命名管道连接或启动 `daemon.cjs`，`call` 按方法名分发。事件经 `broadcast` → `forge-event` → `window.forge.on` 返回。
- **重启后仍是旧代码**　对照 `ProcessControls.jsx` 和 `desktop.cjs` 的 `desktopAction`。完整重启和正式版安装更新会在重启前请求后台 `shutdown`。查 `desktop-plan.test.cjs`、`broker-shutdown.test.cjs`。
- **版本更新**　「版本管理」读取 GitHub 正式发行目录，在已验签的可达路径中选择下载量较小的方案。每个补丁单独重建并核对目录摘要，中间版本不会启动。空闲后一次性切换，保留原程序，等待目标窗口确认。开发版只另存文件。原地降级最低支持能读取分叉数据块的 v0.3.8。
- **Nightly**　`main` 的正式包提供签名业务基线与运行环境文件摘要。`nightly` 推送只生成相对该基线的业务增量。客户端缓存小基线，按清单从本地复用并校验运行环境。预览版签名与正式版签名隔离。检查失败时核对预发行说明中的提交号和基线版本，切回 Stable 可恢复对应正式版程序。

## 会话

- **打开与切换**　`main.jsx` 的 `ChatHost` → `src/chatCache.mjs` 的 `connect`。离线读 `offlineHistory`，在线走 `desktop.cjs` 的 `connectSession` → `omp.cjs` 的 `connect` → `Worker.snapshot`。`id` 用于复用进程，`sid` 标识持久会话。查 `chat-cache.test.cjs`。
- **发送与回显**　`Chat.jsx` 的 `sendPrompt` 先显示本地消息，离线时等待连接，再发 `rpc(prompt)` → `Worker.rpc` → `dispatch` → `send`。OMP 帧从 `Worker.receive` 回到 `Chat.jsx` 的 `receive`。检查回显合并、失败恢复草稿及 `src/useTimelineWindow.js` 的滚动跟随。查 `send-latency-ui-smoke.cjs`、`session-events.test.cjs`。
- **历史断层**　`history-pages.cjs` 的 `prepare` 处理在线快照，`offline` 读离线历史。`src/historyPages.mjs` 的 `attachHistory` 按需请求 `historyPage`。在线分页不可用时看 `history.cjs` 的 `displayHistory`。查 `history-pages.test.cjs`。
- **回退与分支**　`src/chatRewind.mjs` 的 `rewindChat` → `omp.cjs` 的 `Worker.rewind`。恢复文件还经过 `rewind.cjs` 的 `plan`。查 `chat-rewind.test.cjs`、`rewind.test.cjs`。
- **从历史续聊**　`archive-sources.cjs` 检测本机来源，`hermes-history.cjs` 在工作线程中只读查询 Hermes。`ContinueDialog.jsx` → `continueArchive` → `archive-copy.cjs` 的 `copyArchive` → `continue-history.cjs` 的 `buildContinuation`、`createForgeConversation`。按目标树节点新建会话，保留 Forge、原版 OMP、Antigravity 或 Hermes 原件。查 `continue-history.test.cjs`、`archive-copy.test.cjs`、`hermes-ui-smoke.cjs`。
- **跨会话联系**　`forge-chat.ts` 注册 `forge_chat`，经 `forge-jobs.ts`、`job-bridge.cjs` 交给 `chat.cjs` 的 `createChat` 处理请求、历史和回执。查 `chat.test.cjs`。

## P0

- **压缩提示**　`forge-compaction.ts` 的 `session_before_compact` 为本地 `context-full` 准备基线和 `summaryBudget`，`session.compacting` 调用 `compaction-prompt.ts` 的 `buildCompactionPrompt`。集成验证见 `compaction-smoke.cjs`。
- **约束与历史**　旧版 v2 增量摘要省略的条目继续继承。v3 每次生成完整交接，压缩模型自行选择相关要求，不再自动补回往期执行清单。省略的要求和已有执行依据可沿分支历史回查，不改变原日志或验收状态。结构不完整时不会把缺失当作清空。发送前正文、拆分轮次和文件附录合计最多 6,144 Token，原话摘录另限 3,072 Token。旧会话发送时同样受限，已保存的真实请求快照不变。
- **校验提示与后续决定**　句尾中文冒号、句号的差异沿用原文。格式异常留在原日志和 `/forge-p0 详情`，不再抄进后续摘要。完整增量摘要按编号隔离异常执行记录。用户后续更改决定时，可按提示的轮次用 `forge_recall turn` 核对原话。相关话题只作回查线索，不授予权限，也不会自动撤销其他限制。
- **旧会话升级**　下一次本地软压缩时，`preserveData.forgeCompaction.version` 更新到 3。初次转换会将旧版合并记录交给压缩模型筛选。旧版冷档文件仍可从分支重建，v3 直接从当前分支读取省略的记录，无需额外复制历史。
- **回查**　用 `/forge-p0` 看常驻和冷档计数，`/forge-p0 详情`、`/forge-p0 冷档` 查当前分支。`forge_recall` 的 `milestone` 按编号查完整常驻或冷记录，关键词和 `*` 只查冷档。用 `query` 和 `turn` 核对原始发言。查 `forge-recall.test.cjs`、`recall-smoke.cjs`。
- **压缩后注入用户原话**　在「设置 → 配置与插件 → 全局 → 模型与上下文」设置，默认关闭。新对话和未单独设置的旧分支在下次本地软压缩时读取全局值。`/forge-p0 原文` 查看当前分支设置和来源，`/forge-p0 原文 on` 或 `/forge-p0 原文 off` 固定本分支选择，`/forge-p0 原文 default` 恢复跟随全局。开启时，近期完整对话和工具结果与较早原话共用原有保留预算。优先保留用户发言和短追问所指的回复，长引用可能节选。按摘录中的编号用 `forge_recall turn` 回查。切换不会改写已有摘要或关闭 P0 保护。
- **查看压缩后的上下文**　展开压缩卡片，默认显示「压缩摘要」。切换到「完整上下文」可分类或按原始顺序检查压缩后首次主模型请求，支持搜索和复制。快照取自 FOMP 发送前，后续供应商适配或网关改写可能改变内容。历史原话放在 `<historical_excerpts>` 内，沿用中文轮次和角色标识，不构成新授权。没有快照的旧记录可在会话已连接、保留计划可用时按原预算和当前分词规则重建摘录，重建结果不代表当时完整请求。查看不会主动连接模型。
- **压缩期间发送卡住**　查 `compact-queue.cjs` 的 `intercept`、`flush` 和 `compact-queue.test.cjs`。压缩进度与重连记录见 `compactions.cjs` 的 `observe`、`remember` 和 `session-events.test.cjs`。

## 存储

- **主库在哪里**　独立版 `daemon.cjs` 启动 `conversation-sync.cjs` 单写线程。`conversation-primary.cjs` 的 `openPrimary` 首次校验并导入私有 `home/.omp/agent/sessions/`，冻结旧原件。持久副本在 `data/conversations.sqlite`。外部原版 OMP 历史另由 `legacy-history.cjs` 只读打开。
- **为什么还有 JSONL**　`omp.cjs` 的 `Worker.start` 先检查租约，再由 `checkout` 将已有会话展开到 `data/runtime/sessions/`。`checkpoint` → `conversation-index.cjs` 的 `NativeIndex.sync`、`commitFile` → `conversation-store.cjs` 的 `ConversationStore` 写回主库。
- **附件或侧文件缺失**　`commitFile` 调 `conversation-bundle.cjs` 的 `captureJournal` 收集关联文件，`conversation-journal.cjs` 的 `inspectJournal` 校验日志。查 `conversation-sync.test.cjs`。
- **打开长对话慢**　首次打开时后台并行建立分页索引，后续复用未变的页。翻页只读取目标范围的正文，搜索仍覆盖已索引的历史。快照不匹配时优先读取工作日志。
- **冷恢复慢**　`conversation-primary.cjs` 的 `checkout` 并行准备主日志和附属文件，校验后最后发布主日志。用 `node tools/session-lab/fixtures/many-files.cjs` 分开测量首次导入、恢复、写回、回收和再次打开。样本由脚本合成。退出时同步更改，近期工作副本保留供下次复用。
- **回收或恢复异常**　`reclaim` 在写回成功并排除占用后调用 `retire` 回收工作副本。命令行 `tools/engine/fomp.cjs` 用 `nativeHistoryOpen`、`nativeHistoryClose` 通知后台。查 `conversation-primary.test.cjs`、`conversation-sync.test.cjs`。
- **列表与正文不一致**　`history.cjs` 的 `createProjectIndex` 合并活动日志与 SQL 目录，同一 `sid` 优先活动日志。`sql-history-reader.cjs` 的 `withHistoryFile` 校验 SQL 快照，过期时从工作文件重读。查 `primary-history.test.cjs`、`sql-history-reader.test.cjs`。

## 树配置

- **移动后目录没变**　`Sidebar.jsx`、`ProjectDialog.jsx` → `scopes.cjs` 的 `projectTree`、`projectEdit` → `editTree`。`scopes.json` 记录节点和会话归属。树内移动只改归属，新会话从 `treeSnapshot` 取最近的工作目录。查 `project-tree.test.cjs`、`sidebar-sort.test.cjs`。
- **哪层设置生效**　`ScopeSettings.jsx` → `scopeGet`、`scopePreview`、`scopeUpdate`。`layers` 按全局 → 祖先 → 当前项目 → 会话合并，未入树时按 `cwd` 查项目层。`omp.cjs` 的 `launchOptions` 用 `resolve`、`args` 生成启动参数。继承用例见 `project-tree.test.cjs`。

## 插件

- **模型权重放在哪里**　在「设置 → 插件目录 → 模型与权重目录」添加或修改目录。默认目录用于新下载，其他目录供 AI 查找已有模型。项目或会话可覆盖整组目录，恢复继承后跟随上级。重载会话进程后生效。移除目录只移除配置，不改已有文件、下载任务或 ComfyUI 的搜索路径。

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
