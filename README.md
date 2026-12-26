# revar_forge

revar_forge 是一款 Windows x64 桌面工作台，内置基于 [Oh My Pi](https://github.com/can1357/oh-my-pi) 的 FOMP 引擎。可以按项目整理对话，在同一窗口查看任务、终端、文件改动和子代理进度，也可以从本机已有的 OMP、Antigravity 或 Hermes 历史接着聊。

**[下载 Windows x64 完整便携版](https://github.com/revaraver/revar_forge/releases/tag/v0.3.5)** · [最新更新](https://github.com/revaraver/revar_forge/releases/latest) · [架构与排查](docs/ARCHITECTURE.md)

## 第一次使用

v0.3.6 只提供增量更新。首次安装请先下载 v0.3.5 完整包，再进入「设置 → 常规 → 检查更新」。旧版安装遇到 EPERM 时，全部退出后右键以管理员身份运行旧版再更新。

从 v0.3.6 起，Windows 正常启动桌面端会请求管理员权限，取消即退出。更新助手拉起的首次启动沿用助手权限。新启动的后台、终端和工具也可能继承管理员权限，请只加载可信插件和项目。单独运行命令行不会主动提权。

手动压缩完成后可在压缩卡片中打开「完整上下文」。本地预览包含当前系统提示词、已启用工具、摘要和保留消息，无需再发消息。首次主模型请求会替换预览，具体工具、消息及格式以实际请求为准。

1. 在发布页的 Assets 中下载 `revar_forge-v版本号-windows-x64.zip`，完整解压到自己有写入权限的目录。GitHub 的 Source code 压缩包只含源码。请勿直接在压缩包内运行。
2. 打开 `revar_forge` 文件夹，双击 `revar_forge.exe`。无需另装 Node.js、OMP、Hermes 或 Antigravity。查看本机历史无需先登录模型服务。
3. 要发送消息，在程序目录打开 PowerShell，执行 `.\fomp.cmd login` 登录支持的服务，或通过首页的「打开模型配置目录」配置 `models.yml`。在「设置 → 配置与插件 → 模型与上下文」选择默认模型。需自备模型账号或本地服务，第三方服务可能收费。
4. 打开工作文件夹，创建对话。全新正式版默认「要求许可」。输入区下方可切换权限。「最大放权」会自动批准工具和文件操作，请仅在可信项目中使用。可选插件需要单独配置和授权。

**在终端使用 FOMP**　首次使用页或「设置 → 常规」可选择为当前 Windows 用户注册 `rf` 和 `fomp`。注册后重新打开终端，在工作目录输入任一命令。已有同名入口时先检查它指向哪里。未注册也可以在程序目录执行 `.\rf.cmd` 或 `.\fomp.cmd`。不要将 `runtime\omp` 加入 PATH，直接运行其中的程序会绕过 Forge 的配置和会话管理。命令行的默认工具审批与桌面版不同，见下文。

**内置扩展**　首次启动桌面端或命令行时，Forge 会在独立配置目录安装中文设置、词典和 Strata 原生视频扩展，无需安装原版 OMP。在 FOMP 终端可输入 `/sz` 或 `/settings-zh 压缩`。更新时保留用户改过的文件。涉及模型请求改写的扩展仍需单独选择安装。

**Google 登录**　发行版不包含上游 OMP 专用的 Google AI Ultra OAuth 客户端。该登录入口即使被上游列出也无法使用。可以配置自己的 Google API 密钥，或使用其他模型服务。

**已有对话**　侧栏默认显示 Forge 及检测到的外部来源。在「设置 → 常规 → 侧栏对话来源」可分别隐藏、恢复自动显示。新安装后刷新侧栏即可重新检测。Hermes 优先读取 `HERMES_HOME` 下的 `state.db`，默认检查 `%LOCALAPPDATA%\hermes` 和用户目录下的 `.hermes`。

外部历史只读。点击「在新对话中继续」并选择 Forge 项目，复制可恢复的用户和助手文字或选区到独立对话。Hermes 的附件、工具状态和思考过程不会迁入。长对话在本地保留文字，模型使用摘录和最近消息。续聊不会自动发送，下一次发送前请确认内容适合交给所选服务。

**查找旧对话**　按 `Ctrl+K` 可在已启用来源中查找标题和正文。点放大镜可以限定当前来源或只搜标题、正文。点击正文结果可打开对话并定位到消息。`Ctrl+F` 在当前对话中查找，默认从最近两天开始，点「搜索更多」可向前扩展。

记不清名称时，可以输入 4 至 48 个字符。搜索优先显示精确命中，再按文字相似度补充相近结果。相近正文只在已有索引里选取有限的候选，需要与原文有连续三个相同的字符。点击后高亮历史里的实际写法。拼写匹配在本机完成，不用联网或模型，含义相近但写法完全不同的名称可能搜不到。

标题可直接搜索。打开「设置 → 存储管理 → 搜索索引」，可为已有的 OMP、Antigravity 和 Hermes 历史分别建立正文索引，无需先归档或导入。Forge 自动维护自己的索引，旧数据有遗漏时可点「补齐」。外部索引会在本机 `revar_forge-data/data/search-index` 保存可见正文和定位信息。隐藏来源会暂停维护并将其排除在搜索范围外。清理索引只删除该来源的本地索引，原对话和附件保留。原应用缺少部分历史时，搜索结果可能不全。

也可以在普通对话中明确要求 AI 查找以前讨论过的项目，并在提问中写出关键词。`forge_chat` 可用本轮提问里的原词搜索其他对话，凭命中结果回看附近原文。搜索在本地进行，工具返回的片段会进入当前模型的上下文。搜索本身不会向旧对话发消息。

Hermes 侧栏读取本机 `state.db`、`projects.db` 和桌面端的项目排序、折叠及置顶偏好。项目概览把「主页」放在前面，每项默认预览最近三条。点击项目名查看全部会话，箭头控制折叠。消息平台单独分组。在 Forge 做的显示调整只保存到 Forge。仅有历史库时，仍可按记录中的仓库和工作目录整理历史。外部来源不会写入原应用或启动它的网关。

Hermes 压缩后的连续历史段会合并为一个对话。并行分支、找不到父记录或无法确认连续关系的可读历史可以独立显示。已有索引在启用该来源后自动补齐。可在「搜索索引」中查看 Hermes 历史段收录情况。原始记录不完整时，已收录的历史段也可能只包含部分正文。

### 新安装的默认值

全新数据目录没有预选模型和服务凭据。FOMP 默认思考强度为 `high`，压缩阈值由引擎决定，空闲压缩和异步压缩默认开启。Forge 的普通子代理和压缩模型默认跟随主对话，允许在设置里单独指定。实际能力和上下文窗口由模型及其提供方决定。

在「设置 → 配置与插件 → 模型与上下文」中，给普通子代理、压缩或命名选择固定模型后，可以在对应行单独选择思考强度。沿用父模型或跟随当前对话时不单独指定。普通子代理在下次派发时读取设置，压缩模型和档位在下次连接会话进程时生效。命名是全局设置，也可在「对话命名」中修改，自动命名和 AI 建议标题共用同一选择。Fuse 仍单独配置。

「设置 → 配置与插件 → 全局 → 模型与上下文」中的「压缩后注入用户原话」默认关闭。开启后，下一次本地软压缩会从保留最近消息的预算中分出一部分，优先摘录较早的用户发言。新对话和未单独设置的分支都跟随全局。输入 `/forge-p0 原文` 查看当前选择，追加 `on` 或 `off` 固定本分支，追加 `default` 恢复跟随全局。关闭此项仍保留 P0 保护和历史回查。

桌面的「要求许可」只适用于 Forge 启动的会话。直接通过 `fomp.cmd` 进入原生命令行时使用引擎自己的权限策略，原生默认 `yolo` 会自动批准工具操作。请先确认工作目录和权限。FOMP 有独立的用户配置，但仍会发现本机环境变量、项目配置和指令。

同版本的本机构建和正式包可以沿用同一个 `revar_forge-data`。换程序目录时，先在原程序「全部退出」，再让新程序与原数据目录同级，或在启动时将 `FORGE_PRIVATE_ROOT` 指向原数据目录的绝对路径。解压到其他位置时不会自动搜索旧数据。手动指定过安装路径的插件仍会引用原位置。

## 可选接入 Magpie

先在本机 Magpie 配好自己的模型服务并启动网关。在 `revar_forge.exe` 所在目录打开 PowerShell，运行以下命令生成指向本机配置目录的适配器。

```powershell
.\runtime\node\node.exe .\magpie-adapter.cjs
```

复制执行输出的 `magpie plugin add '…\forge.agent.mjs'` 命令。执行 `magpie plugin list` 查看是否为 `on`，再用 `magpie models revar_forge` 查看可选模型。可以在 Magpie 的 Agents 中为 `revar_forge` 选模型，也可以执行 `magpie revar_forge 提供商/模型ID`，将最后一项换成列表中的实际值。回到 Forge 刷新模型目录。

适配器文件默认保存在同级 `revar_forge-data/`，使用 `FORGE_PRIVATE_ROOT` 时请在相同环境下生成。换机或改变数据路径后需重新生成并登记。不要复制别人的适配器或含密钥的 `models.yml`。

## 把选定的设置分享给朋友

在「设置 → 配置与插件 → 全局 → 模板与迁移」中打开配置分享。选择想带走的提示词、压缩策略、子代理、扩展或技能。核对预览和排除项，再导出分享文件。朋友在同一位置导入，选择需要的项目，检查同名冲突后确认。双方都需使用支持配置分享的版本。这是一次性导入，不会在两台电脑之间持续传输设置。

- 只发送检查过的分享文件。勿发送整个数据目录、模型配置、登录凭据、对话数据库或含个人路径的配置导出。提示词、脚本和技能正文也可能写有个人信息，自动检查无法识别所有隐私。
- 扩展及技能可能包含可执行代码，确认来源和内容可信后再允许导入。外部依赖、模型服务和本机路径由接收方自行配置。已有会话请等空闲后重启会话进程，终端退出后重新进入。
- 首页「打开模型配置目录」和 `.\fomp.cmd config path --json` 都可定位私有 `home/.omp/agent/`。其中 `APPEND_SYSTEM.md` 是个人追加提示词，`config.yml` 是引擎配置，`agents/`、`extensions/`、`skills/` 分别存放角色、扩展和技能。Forge 桌面内置的并行派发引导无需另行复制。

## 项目中心

在「配置与插件 → Forge 插件」选择随程序提供的「项目中心」，全局启用 AI 能力后，新会话就能按名称、标签、上级项目或路径查找成果。面板可单独开启，在「项目归档」里只读浏览、筛选和复制路径。新建独立项目时，Agent 会先查重，优先使用项目中心目录。已有文件留在原处，插件或脚本可以归到不同目录的上级项目下。

说「归档一下」会按项目保存位置、状态和历史，默认仅登记。需要副本时可指定本地快照，或授权备份到已有的 GitHub 私有仓库。远程备份需要 Git 和已登录的 GitHub CLI，目录需指定包含的文件或子目录。每个项目使用独立的 `forge-archive/<项目 ID>` 分支。已单独登记的嵌套项目、常见凭据文件、缓存及超过 16 MiB 的单文件会跳过。单份快照最多 256 MiB、10,000 个文件。自动过滤无法识别所有敏感内容，首次上传前请核对范围。

Windows 上若有 `D:\git`，项目中心位于 `D:\git\Revar-Projects`，否则使用 `%LOCALAPPDATA%\Revar-Projects`。搬迁时单独复制该目录，保留 `.revar` 内的项目库和快照。登记在其他位置的源文件需另行备份。

## 更新、备份和换机

在「设置 → 常规」的版本信息下展开本版说明，离线也能查看。自 v0.3.3 起，检查到新版本后会从 GitHub 读取对应版本的公开说明。说明加载失败不影响验签和下载。v0.3.2 用户可在升级前打开 [发布页](https://github.com/revaraver/revar_forge/releases/latest) 查看更新内容。

本机使用的扩展、模型路径及凭据不随公开包分发，也不要求朋友安装。公开版保留通用工作流。

- 打开「设置 → 常规 → 检查更新」。从 v0.3.2 开始，正式版在有匹配的增量包时显示两种下载大小，优先下载增量。新程序会在临时目录完整重建、校验，仍需预留完整程序的磁盘空间。没有适配的增量包或校验失败时可以选择完整包。v0.3.1 及更早版本首次升级需下载完整 ZIP。手动首次安装也请选择 ZIP。
- 安装会等任务、终端和原生会话结束，保存草稿，完整重启并保留上一个程序目录。可以取消等待。开发版只下载完整包，不覆盖源码或开发安装。
- 从已安装的 v0.3.4 发起后续更新时，程序根目录额外放置的普通文件、解压的插件包和文件夹会保留原路径。若新版新增同名项，原件留在上一版备份目录，更新结果会提示位置。请勿把个人文件放进 `backend`、`runtime`、`plugins` 等程序自带目录。目录联接、源码目录和内嵌数据目录仍受限制。
- 从 v0.3.2 或 v0.3.3 首次升级时仍由旧版执行安装。请先将额外文件和文件夹暂移至程序目录外，关闭占用安装目录的程序或终端，更新后再放回。已经下载其他版本的用户可先取消更新，再重新检查。
- 程序和数据默认在同级的 `revar_forge/` 与 `revar_forge-data/`。备份或搬迁前选择「全部退出」，等后台和命令行都退出后，复制完整数据目录。外部项目和自定义媒体目录需另外备份，换机后可能需要重新登录并重新指定路径。
- 数据目录包含历史、配置和登录信息，**给朋友分享发布页链接即可**。请勿分享个人数据目录或自用安装目录。Windows 可能对没有 Authenticode 签名的程序显示提示，请核对下载来源和发布页列出的 SHA-256。

## 许可

项目自有代码采用 [MIT + NO CLAUDE（MITNC-1.0）](LICENSE)，允许个人和商业使用，对 Anthropic 及许可中定义的其他受限方保留权利。第三方组件沿用各自许可，见包内 `THIRD_PARTY_NOTICES.txt` 和各运行时许可文件。引擎基于 [OMP 19.6.0](https://github.com/can1357/oh-my-pi/tree/f8e5b80af1229795be26731e0904864a0090f3de)，附 [上游许可](tools/engine/LICENSE.omp) 和 [存储补丁](tools/engine/forge-sql.patch)。

内置引擎中的 Gemma 3 分词器数据及 OMP 修改版受 [Gemma 使用条款](https://gemma.ai/resources/terms) 第 3.2 节及其禁止使用政策约束。请阅读 [Notice](Notice) 和随包 `THIRD_PARTY_NOTICES.txt` 内的完整条款。后者还包含 OMP、Bun、JavaScriptCore、TinyCC 等组件的声明和重新链接说明。

## 开发导航

`.forge-runtime-*`、`dist-v2/`、`win-runtime/` 是本地构建或运行目录。日常使用 `npm run build` 同步独立版，运行中的应用按下方说明分级重启。

| 遇到的问题 | 先看哪里 |
| --- | --- |
| 打开慢、发送后无回显、续聊或翻页异常 | [会话](docs/ARCHITECTURE.md#会话) · `src/main.jsx` 的 `ChatHost` |
| 压缩后丢约束、重复执行、找不到冷档 | [P0](docs/ARCHITECTURE.md#p0) · `backend/forge-compaction.ts` |
| 历史缺失、工作副本未回收、命令行续聊异常 | [存储](docs/ARCHITECTURE.md#存储) · `backend/conversation-sync.cjs` |
| 移动项目后目录或配置不符 | [树配置](docs/ARCHITECTURE.md#树配置) · `backend/scopes.cjs` |
| 插件装了却没工具、面板打不开 | [插件](docs/ARCHITECTURE.md#插件) · `backend/plugin-catalog.cjs` |
| 派单失败、成员未停止、报告未送达 | [Fuse](docs/ARCHITECTURE.md#fuse) · `backend/fuse.cjs` |

## 开发与安装数据

- `npm ci` 安装开发依赖。`npm start`、`revar_forge.cmd` 与 `win-runtime/` 的旧入口均启动独立版。独立版缺失时停止，避免误开系统 OMP。
- 源码树的 [backend/locations.cjs](backend/locations.cjs) 使用 `FORGE_DATA` 和 `FORGE_OMP`。窗口通过 `window.forge` 通信。首次升级时自动迁移旧版布局、设置和草稿，原有历史工具记录与配置导出文件仍可读取。
- 独立版程序在 `.forge-runtime-standalone/`。包内 `locations.cjs` 调用 [engine.cjs](backend/engine.cjs) 的 `activate()`，默认数据根为程序包同级的 `revar_forge-data/`，可用 `FORGE_PRIVATE_ROOT` 指定。
- 数据根内的 `data/` 存主库、配置和已安装插件，`home/.omp/agent/` 是私有 OMP 配置与扩展目录，`workspace/` 是默认工作目录。构建和同步只发布程序，安装数据独立保留。

## 独立版怎样构建和更新

- **准备桌面壳**　在 Windows x64 下按 `tools/engine/lock.json` 选择 Node。首次构建时依次运行 `npm run build:test-ui`、`npm ci --prefix tools/windows`、`npm run build:exe` 生成 `win-runtime/`。
- **准备引擎**　`npm run engine:prepare` 准备固定上游源码和 `omp.exe`。将对应正式包的 `runtime/omp/fomp.exe` 复制到 `.forge-runtime-engine/19.6.0/release/fomp.exe`。构建按 `tools/engine/primary-lock.json` 中的 `releaseSha256` 验证。开发者本机另有的开发引擎不能用来生成正式包。
- **从源码重建**　安装 Bun 1.4.5，从 `@oh-my-pi/pi-natives-win32-x64@19.6.0` 取出 `pi_natives.win32-x64.node` 放到 `.forge-runtime-engine/19.6.0/`。运行 `node tools/engine/rebuild-primary.cjs --release`。脚本核对原生模块与补丁，使用 `forge-sql.patch`，并通过 `release-engine.mjs` 构建插件排除 OMP 专用登录模块。字节码构建的摘要可能不同，脚本只生成候选文件，验证后再更新缓存和锁。
- **首次打包或换运行环境**　`npm run build:standalone` 组装桌面壳、Node、引擎和依赖。包内入口为 `revar_forge.exe`、`rf.cmd` 和 `fomp.cmd`。
- **更新已有独立版**　`npm run sync:standalone` 校验并复用现有引擎和 Node。[构建脚本](tools/engine/build.cjs) 在暂存区重建前端，更新桌面、后端、清单内插件、压缩扩展和锁文件。
- **分发**　`npm run build:release` 生成独立的 `.forge-runtime-release/revar_forge/` 和第三方声明。维护者使用本机签名密钥运行 `npm run package:release` 生成 ZIP 和 `update.json`。保留上次签名清单及 ZIP 时还会生成针对上一版的 `.delta` 和 `delta-v旧版本.json`，重建目录校验通过后才可随完整包发布。可用 `npm run package:release -- --from x.y.z` 指定已留存的旧版基线。客户端只接受官方仓库中签名验证通过的更新。

同步只更新当前源码根目录下的 `.forge-runtime-standalone/`，不影响另行复制的安装包。`npm run build` 同时把同一份界面资源复制到 `dist-v2/` 供离屏测试。`npm run build:test-ui` 仅生成测试界面。

## 改动何时生效

- 渲染层改动发布后选“重新加载窗口”。`desktop.cjs` 或主进程加载的模块改动选“重启桌面端”，后台和终端仍在运行。
- 单个会话的启动配置或 AI 插件变更可重启该会话进程。`daemon.cjs`、`omp.cjs` 等后台代码变更选“完整重启”，同步文件本身不会重启进程。
- P0 源码由独立版构建脚本打包为 `runtime/forge-compaction.ts`。独立版启动时 `privateRuntime` 校验并更新私有扩展，新启动的会话进程加载它。

## 快速验证

`npm run check` 做语法检查。用 `node --test backend/engine.test.cjs` 验证路径和受管扩展。独立版用 `npm run test:standalone` 验证命令行与后台，用 `npm run test:standalone-ui` 验证桌面界面。

维护者可用 `npm run release:check -- --from 0.3.3 --from 0.3.2` 一次完成打包测试、正式构建、签名和隔离升级验证。将版本号换成已发布且本地留有签名清单和 ZIP 的基线。生成增量时，打包脚本会用旧版客户端离线验证完整包和增量重建、程序切换、个人配置保留及分享包导入，通过后才替换分发文件。单独复核可运行 `node tools/engine/verify-release.cjs 旧版本号`。命令不上传文件。只发增量时上传 `update.json`、各基线的 `.delta` 和 `delta-v旧版本.json`，保留本地 ZIP 供下次差分。需要首次安装和完整包回退时一并上传 ZIP。
