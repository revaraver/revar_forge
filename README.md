# revar_forge

revar_forge 是一款 Windows x64 桌面工作台，内置基于 [Oh My Pi](https://github.com/can1357/oh-my-pi) 的 FOMP 引擎。可以按项目整理对话，在同一窗口查看任务、终端、文件改动和子代理进度，也可以从本机已有的 OMP、Antigravity 或 Hermes 历史接着聊。

[GitHub Releases](https://github.com/revaraver/revar_forge/releases) · [安装与更新](#安装与更新) · [插件与本地配置](#插件与本地配置) · [开发与发布](#开发与发布) · [架构与排查](docs/ARCHITECTURE.md)

## 安装与更新

**v0.6.0 已提供完整包和从 v0.5.0 升级的增量包。** 已安装 v0.5.0 的用户可在「设置 → 关于」检查 Stable 更新。首次安装或仍使用 v0.4 系列及更早版本时，请从 GitHub Releases 的 Assets 下载 `revar_forge-v0.6.0-windows-x64.zip`，核对发布页列出的 SHA-256。GitHub 自动生成的 Source code 压缩包只含源码。

1. 已有安装时，先选择「全部退出」，等后台和命令行退出，备份完整的 `revar_forge-data/`。将旧程序目录移到一旁，保留原数据目录。
2. 将 ZIP 完整解压到当前用户可写的位置。让新的 `revar_forge/` 与 `revar_forge-data/` 同级，切勿只替换 EXE。首次启动会创建缺少的数据目录。
3. 双击 `revar_forge/revar_forge.exe`。无需另装 Node.js、OMP、Hermes 或 Antigravity。查看本机历史无需登录模型服务。

在「设置 → 关于」查看项目、作者和「本版更新说明」，选择「更新通道」后点击「检查更新」。核对下载量和更新路径，下载完成后点击「安装并重启」。切换通道本身不会安装更新。

跨版本更新时，说明按从新到旧的顺序列出当前版本之后的改动，可点击版本号收起或展开。下载完整包也可以查看中间版本的说明。切换通道时会合并重复条目，降级只显示所选版本的说明。若累计说明不可用，仍可查看目标版的签名说明并继续更新。

| 通道 | 更新方式 |
| --- | --- |
| Stable 正式版（默认） | 只检查正式版。跨多个版本时，客户端依次重建并校验，最后只安装一次。 |
| Nightly 实验版 | 同时检查正式版和夜版，提供版本号更高的更新。安装正式版后仍保留 Nightly 选择，后续可直接更新至基于该正式版的新夜版。 |

Nightly 会按需缓存正式版基线，可跳过中间的夜版。若一路检查失败，Forge 会提示原因，仍可安装另一路已验签的新版本。要停止接收夜版，切回 Stable 并检查更新，或在「版本管理」中手动选择正式版。

从 v0.5.1-nightly.11 升级时，保持 Nightly 通道，点击「检查更新」。更新器会自动重建 v0.6.0 基线并应用新夜版补丁，只需安装一次。完成后版本号显示为 v0.6.1-nightly.1 或更新的夜版。

[夜版发布页](https://github.com/revaraver/revar_forge/releases/tag/nightly) 的标题始终显示最新夜版。展开 Assets，下载对应的 `history-v版本号.json`，可按 `entries` 查看同一正式基线下的累计更新说明。页面滚动保留最近两版补丁，历史说明中列出的早期版本可能已无法下载。

安装会等待任务、终端和原生会话结束，期间可以取消等待。Windows 可能在切换程序目录时请求管理员权限。**降级只替换程序，不会回退数据。** 试用 Nightly 或降级前请先备份。

## 开始对话

- 在程序目录打开 PowerShell，运行 `.\fomp.cmd login` 登录支持的服务，或通过首页「打开模型配置目录」配置 `models.yml`。在「设置 → 配置与插件 → 模型与上下文」选择默认模型。需自备模型账号或本地服务，第三方服务可能收费。分发版不包含上游 OMP 专用的 Google AI Ultra OAuth 客户端，可使用自己的 Google API 密钥。
- 打开工作文件夹，创建对话。新安装的桌面版默认「要求许可」。输入区下方可切换权限，「最大放权」会自动批准工具和文件操作，请仅在可信项目中使用。
- 程序默认以普通权限启动。在「设置 → 常规 → 运行权限」可查看桌面端和后台的实际权限。更改启动权限后，等任务空闲再完整重启。Windows 关闭用户账户控制（UAC）时，Forge 跟随系统权限，保留原有启动偏好。后台、终端和插件可能继承管理员权限。

### 在终端使用 FOMP

在首次使用页或「设置 → 常规」为当前 Windows 用户注册 `rf` 和 `fomp`，重新打开终端即可在工作目录使用。换过程序目录时可重新注册。未注册也可在程序目录执行 `.\rf.cmd` 或 `.\fomp.cmd`。请勿将 `runtime/omp` 加入 PATH，直接运行其中的程序会绕过 Forge 的配置和会话管理。

**命令行使用引擎自己的权限策略。** 原生默认 `yolo` 会自动批准工具操作。启动前请确认工作目录、环境变量和项目配置。

### 查找、续聊与回退

- 在「设置 → 常规 → 侧栏对话来源」管理外部来源。外部历史只读。选择「在新对话中继续」可将可恢复的文字或选区复制到 Forge 项目。续聊不会自动发送，下一次发送前请确认内容适合交给所选服务。Hermes 的附件、工具状态和思考过程不会迁入。
- 按 `Ctrl+K` 搜索已启用来源的标题和正文，按 `Ctrl+F` 在当前对话中查找。可在「设置 → 存储管理 → 搜索索引」为外部历史建立本地正文索引。清理索引会保留原对话和附件。也可以明确要求 AI 用提问中的关键词查找旧对话，返回的片段会进入当前模型的上下文。
- 输入 `/tree` 查看会话树和切换分支。在已完成的助手回复下选择「回到这条回复之后」可保留该回复并从这里继续。原分支保留，工作区文件保持原样。独立分支的备忘录从分叉时的内容开始，之后分别编辑。
- 拖入视频后，会话保留本机路径和预览图。原片移动或删除后，需要重新拖入才能回看。支持原生视频读取的 OpenAI API 和 Magpie 的 Codex GPT-6.3 Astra 都可按需读取指定时段的画面与原声。读取的帧和音频片段会发给模型并进入对话记录。只想提供文件位置时，选择「仅发送路径」。
- 输入 `/compact` 手动压缩。完成后可在压缩卡片打开「完整上下文」，预览系统提示词、工具、摘要和保留消息。下一次主模型请求会替换预览。

## 插件与本地配置

会话备忘录、历史搜索和对话压缩由 Forge 内置。可在「会话备忘录」中管理笔记、待办、文件和链接。已迁移的备忘录和已安装到 `revar_forge-data/data/plugins/` 的插件随数据目录保留，无需随程序更新重新导入。

Agent 可以按项目和会话的文件权限修改 `data/plugins/` 中的插件文件。只读模式、受保护路径和允许修改范围仍然生效。后台配置、会话数据库和插件运行数据继续受保护。

Stable 和 Nightly 均不捆绑外部插件。在「设置 → 配置与插件 → Forge 插件」中管理来源和授权。

1. 打开「插件仓库」，填写本机目录或 GitHub 仓库的 HTTPS 地址，点击「添加仓库」。私有仓库请先通过 Git 或 GitHub CLI（`gh`）登录有读取权限的账号，切勿在地址中填写令牌。仓库记录仅保存在本机。
2. 添加或刷新仓库后，在所需插件旁点击「导入」。也可直接用「导入目录」选择包含 `plugin.json` 的文件夹。添加、刷新仓库都不会自动安装或启用插件。
3. 「引用原目录」直接使用来源文件，「安装独立副本」将文件复制到用户数据目录。确认来源可信后，按需启用面板和 AI 工具。移除仓库记录会保留文件和已安装的插件。

在「OMP 扩展与技能」查看已安装的扩展和技能。新装的扩展在下次启动会话进程时加载。

在「设置 → 插件目录 → 模型与权重目录」添加本地模型库，选择新下载的默认位置。其他目录供 AI 查找已有权重。项目和会话可单独设置整组目录，修改后重载对应会话生效。移除目录会保留磁盘文件。此设置不会迁移正在下载的文件或改写 ComfyUI 配置。可选的本机预设来自 `forge.local.json` 的 `modelDirs` 数组，每项填写 `name` 和绝对路径 `path`，首项为默认目录。全局清空列表后不使用预设，恢复默认后重新使用。

Forge 内置第三方 Responses 接口的 GPT-6.2 至 GPT-9 系列提示词兼容。GPT-6.3 Astra 可按需读取本机视频片段。网关未声明音频输入时，中转通道只回传画面。若 Magpie 使用自定义模型名，可在 `revar_forge-data/magpie-model-compat.json` 写入 `{"aliases":{"relay/turbo":"gpt-6.3-astra"}}`，用实际模型 ID 替换 `relay/turbo`，重启会话进程后生效。动态路由组的最终上游由网关决定，需按每次路由转换提示词时可在网关使用 `magpie-model-compat`。

仅在需要通过 Magpie 的 Agents 管理本机 Forge 模型时，才需在「设置 → Magpie」安装 Forge Agent。旧版本登记路径失效时，点击「修复 Forge Agent」。适配器保存在 `revar_forge-data/magpie-plugins/`，更新程序时保留，修复后仍沿用原有启停设置。

### 可选的 forge.local.json

如需预设插件来源或外部服务路径，将 `forge.local.json` 放在 `revar_forge-data/` **同级**。以下示例中的相对路径都以配置文件所在目录为起点，按需保留相应字段即可。

```json
{
  "pluginRepositories": ["./plugin-sources"],
  "paths": {
    "FORGE_COMFY_ROOT": "./services/ComfyUI_portable",
    "FORGE_FLOW_ENTRY": "./services/flow/dist/index.js",
    "FORGE_PROJECTS_ROOT": "./projects"
  }
}
```

`pluginRepositories` 是仓库地址数组。尚未在界面保存仓库列表时，Forge 使用这里的初始列表。**界面中直接输入的相对仓库路径**以 `revar_forge-data/data/` 为起点。`paths` 中的三项分别指定 ComfyUI 根目录、Flow 入口文件和项目中心目录，同名环境变量优先。

## 备份、换机与分享

- 选择「全部退出」并等进程退出后，复制完整的 `revar_forge-data/`。其中 `data/` 保存对话、备忘录、设置和已安装插件，`home/.omp/agent/` 保存私有引擎配置、扩展和技能，`workspace/` 是默认工作目录。可用 `FORGE_PRIVATE_ROOT` 指向数据目录的绝对路径。
- 使用了 `forge.local.json` 时请单独备份。换机时保留相对目录结构，另行复制外部项目、媒体、引用的插件目录和项目中心数据。必要时重新登录服务并调整路径。
- 在「设置 → 配置与插件 → 全局 → 模板与迁移」选择要分享的配置，核对预览和排除项后导出。接收方在同一位置导入并确认同名冲突。扩展和技能可能包含可执行代码，请先核对来源。
- 分享程序请发送发布页链接。请勿公开自用安装目录、数据目录、模型凭据或本地配置。自动过滤无法识别提示词和脚本中的所有个人信息。

## 开发与发布

### 日常使用分发版

在 Windows x64 上按 [引擎锁文件](tools/engine/lock.json) 选择 Node.js，依次运行 `npm ci` 和 `npm ci --prefix src --ignore-scripts` 安装主项目和前端构建依赖。将完整包中的 `revar_forge/` 放到源码根目录下，使用 `npm start` 或 `revar_forge.cmd` 启动该分发版。

修改业务代码后运行 **`npm run sync:release`**。它只同步分发版的业务文件，保留 EXE 和运行环境，不会自动重启。请按改动范围自行操作。

| 改动 | 生效方式 |
| --- | --- |
| 渲染界面 | 重新加载窗口 |
| `desktop.cjs` 或桌面主进程模块 | 重启桌面端 |
| 会话启动配置、扩展或 AI 插件 | 重启该会话进程 |
| `daemon.cjs`、`omp.cjs` 等后台模块 | 等任务空闲后完整重启 |

`npm run build` 仅供内部测试。`npm run check` 可检查桌面入口和后端语法。

### 准备公开源码与 Nightly

日常改动和 PR 以 `nightly` 为目标，`main` 保存正式版源码。在源码目录执行 `npm run nightly:prepare` 自动列出变更并检查新增文件。直接在当前分支提交，运行 `npm run nightly:check` 检查已跟踪文件。

执行 `git push origin nightly` 只触发 [GitHub Actions](.github/workflows/nightly.yml) 测试、构建和重建校验。确认要发布时，在 Actions → Nightly → Run workflow 选择 `nightly` 分支并手动运行。没有新提交时跳过发布。

请在提交说明中简述用户可见的变化。两次发布之间的提交会合并展示。每个 Nightly 都直接基于对应的 Stable 构建，沿用上次发布的编号加一，换正式基线后从 `.1` 开始。构建失败不占编号。运行环境或锁定依赖变更时先更新正式基线。

### 制作与发布正式版

1. 同步 `package.json`、锁文件中的正式版本号和 [本版更新说明](src/release-notes.txt)。首次准备桌面壳时，依次运行 `npm run build:test-ui`、`npm ci --prefix tools/windows` 和 `npm run build:exe`。按 [引擎锁文件](tools/engine/primary-lock.json) 准备正式引擎。
2. 先运行 `npm run build:release` 组装正式程序，再运行 `npm run package:release` 生成签名发布资产。v0.5.0 从完整 ZIP 开始。后续自动选择上一正式版生成相邻差分并验证重建结果，同时累积各版本的说明。请保留每版的 ZIP、签名清单、版本目录和 `history-v*.json` 供下次打包。
3. 运行 `npm run release:preview` 在本地预览发布内容。确认 GitHub 上的 `main` 已更新到同一正式版本后，再运行 `npm run release:publish` 发布。发布后将 `main` 合入 `nightly`，供后续预览版使用。

正式签名私钥留在维护者本机，Nightly 使用独立的签名密钥。插件、用户数据、`forge.local.json`、安装包和签名私钥均不得提交到公开源码仓库。

### 源码导航

| 遇到的问题 | 先看哪里 |
| --- | --- |
| 打开慢、发送后无回显、续聊或翻页异常 | [会话](docs/ARCHITECTURE.md#会话) · [src/main.jsx](src/main.jsx) 的 `ChatHost` |
| 压缩后丢约束、重复执行、找不到冷档 | [P0](docs/ARCHITECTURE.md#p0) · [backend/forge-compaction.ts](backend/forge-compaction.ts) |
| 历史缺失、工作副本未回收、命令行续聊异常 | [存储](docs/ARCHITECTURE.md#存储) · [backend/conversation-sync.cjs](backend/conversation-sync.cjs) |
| 移动项目后目录或配置不符 | [树配置](docs/ARCHITECTURE.md#树配置) · [backend/scopes.cjs](backend/scopes.cjs) |
| 插件来源、路径或授权异常 | [插件](docs/ARCHITECTURE.md#插件) · [仓库](backend/plugin-repositories.cjs) · [路径](backend/plugin-paths.cjs) · [清单](backend/plugin-catalog.cjs) |
| 备忘录无法加载或保存 | [面板](src/ForgeMemo.jsx) · [读写](backend/memo.cjs) |
| 派单失败、成员未停止、报告未送达 | [Fuse](docs/ARCHITECTURE.md#fuse) · [backend/fuse.cjs](backend/fuse.cjs) |
| 更新路径或安装异常 | [更新界面](src/ClientUpdate.jsx) · [客户端](backend/client-update.cjs) · [安装](backend/update-install.cjs) |
| 同步或发布异常 | [分发版同步](tools/engine/sync-release.cjs) · [公开源码](tools/engine/public-source.cjs) · [打包](tools/engine/publish.cjs) |

## 许可

项目自有代码采用 [MIT + NO CLAUDE（MITNC-1.0）](LICENSE)，允许个人和商业使用，对 Anthropic 及许可中定义的其他受限方保留权利。第三方组件沿用各自许可，见包内 `THIRD_PARTY_NOTICES.txt` 和各运行时许可文件。引擎基于 [OMP 19.6.0](https://github.com/can1357/oh-my-pi/tree/f8e5b80af1229795be26731e0904864a0090f3de)，附 [上游许可](tools/engine/LICENSE.omp) 和 [存储补丁](tools/engine/forge-sql.patch)。

内置引擎中的 Gemma 3 分词器数据及 OMP 修改版受 [Gemma 使用条款](https://gemma.ai/resources/terms) 第 3.2 节及其禁止使用政策约束。请阅读 [Notice](Notice) 和随包 `THIRD_PARTY_NOTICES.txt` 内的完整条款。后者还包含 OMP、Bun、JavaScriptCore、TinyCC 等组件的声明和重新链接说明。
