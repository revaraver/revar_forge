---
name: local-comfyui
description: 使用 Forge 本地 ComfyUI 画图、重绘、编辑、抠图、生成视频、音乐或设计音色，查看模型、守卫、队列、工作流和任务产物。支持 MOSS、MiniMax H3、Illustrious、Krea2 等模板。
---

## 发现能力

使用本会话授权的 comfy MCP。先看 `comfy_status` 的 `mcp.version`、`reload_required`、`online` 和 `guard`。若只有 inspect、run_raw_workflow、collect 三个工具，说明该连接尚未加载新工具。报告这一点，在 Forge 的 MCP 管理中安全重载后再继续。磁盘文件更新不能证明在用进程版本。

`comfy_list_workflows` 离线列出所有工作流和预设。传 `engine` 查看模板，传 `preset_id` 查看画风或音色。用 `comfy_list_models` 的 `filter` 搜索实际加载器，例如 `moss`，可按 `group` 分组。架构是文件名推断。`comfy_node_info` 的 `node` 需要准确节点名，`refresh=true` 刷新缓存。`comfy_inspect` 只看队列和节点名称，不能用节点名判断已安装权重。不要反复拉取全部节点定义，也不需要为常规任务阅读节点源码。

## 按用户需求选择一个工作流

- 文生图用 `comfy_txt2img`。`engine` 支持 `moss`、`illustrious`、`krea2`、`minimax`。`auto` 采用 MOSS。前两种支持 `style` 画风编号 01、02、03，画风参数可用显式采样参数覆盖。单批 `batch_size` 为 1 到 8，MiniMax 限一张。未要求批量时只做一张。
- MiniMax H3 多图参考用 `comfy_minimax_image` 的 `ref_images`。原图重绘用 `comfy_img2img`，指令编辑用 `comfy_edit`，带遮罩重绘用 `comfy_inpaint_diff`，去背景用 `comfy_cutout_rgba`。输入使用 ComfyUI input 内的文件名。对用户指定的工作或媒体目录内文件先用 `comfy_upload_input`，把返回的 `input` 传给对应参数。不要导入无关素材。
- 视频用 `comfy_minimax_video`，可选参考图组 `ref_images` 或首帧 `first_frame` 加可选尾帧 `last_frame`，`lock_audio` 可锁定音轨。默认 124 帧，24 fps。宽高使用 32 的倍数。
- 音乐用 `comfy_music`，默认 `minimax3`，也有 `acestep15`、`yue2`、`stable_audio3`。声音设计用 `comfy_voice_design`，提供 `text` 和 `instruct` 或标记 `design=true` 的 `voice`。参考记录不能直接用作声音设计。

首次使用或切换模型时，给对应高级工具传 `dry_run=true`。例如 `comfy_txt2img` 参数 `{"engine":"moss","prompt":"雨中的神社","dry_run":true}`。核对 `valid`、`issues`、`weights`、尺寸、种子和批量。缺少依赖时报告具体文件或节点，不能擅自改用其他引擎、下载权重或切换远程服务。用户指定固定种子时保持不变。确认后以相同参数和种子移除 `dry_run` 提交。仅用户确需自定义工作流时，用 `comfy_validate` 预检已审核的 API JSON，然后用 `comfy_run_raw_workflow`。预检不能代替节点执行。

## 本机原生引擎

仅在工具列表包含 `comfy_native_cache` 且 `guard.route=guard`、守卫在线时使用。默认工作流仍交给 ComfyUI。明确选择原生后端时，`online=false` 仅表示 ComfyUI 服务未连接，先核对原生工具的 `dry_run` 和 `comfy_native_cache` 的 `guard_online`。原生任务使用便携版 Python 和本机配置，输入可用授权工作或媒体目录下的绝对路径，也可用 ComfyUI input 中的相对文件名。

- `comfy_minimax_image` 和 `comfy_minimax_video` 传 `backend=tela`。视频选 `i2v_turbo` 或 `fl2va`，24 fps，帧数向下对齐到 4n+1，最少 5 帧。检查预检返回的 `frames`。默认启用 RAM 缓存，`cache=false` 单次运行。锁音轨时自动走 Tela 命令行。
- `comfy_sdcpp_video` 的 `mode` 选 `ltx25_i2v`（8n+1 帧，默认缓存）或 `wan22_i2v`（4n+1 帧，上限 97，单次运行）。宽高均为 32 的倍数。
- `comfy_anime4k` 接受图片或视频 `input`。`comfy_voice_design` 传 `backend=qwen3` 使用 Forge 随附的独立声音设计脚本。
- 原生任务按 `prompt_id` 用 `comfy_wait` 或 `comfy_collect` 收取，文件已由工作进程写入。查询 RAM 缓存用 `comfy_native_cache`。释放空闲缓存时传 `action=release` 和明确的 `slot`，可选 `minimax_image`、`minimax_video`、`ltx25_video`。只在需要释放全部空闲缓存时用 `all`。
## 运行和收取

`FORGE_COMFY_PORT` 指定本机端口。监控面板通过 `FORGE_COMFY_ROOT` 指定 Windows 便携版安装目录的绝对路径。默认端口下可自动识别与 Forge 同级、含 `ComfyUI/main.py` 的 `ComfyUI_windows_portable`。没有本地安装目录时仍可连接已启动的服务。精简监控面板的「全部」视图没有已登记图库时，可用 `FORGE_COMFY_OUTPUT_DIR` 指定额外的本机图库目录。

端口 8188 支持通过 `FORGE_COMFY_GUARD=1` 明确启用本机 GPU Miner Guard。未指定时，Windows 仅在插件本机配置 `sidecars/comfy.local` 的 `guardDir` 指向已安装目录时自动启用。公开包不带个人守卫路径。

本机默认端口 8188。使用同一条 Forge 提交路径。守卫路径启用时，先由 GPU Miner Guard 协调显存。`guard.route=direct` 表示当前端口或环境未走主动守卫，`forge_active` 只表示守卫持有状态。预期使用守卫却未接入或守卫不可达时先报告，禁止通过 curl、修改环境或重启服务绕过。不要依据端口不可达、日志时间或锁文件日期认定进程已退出。禁止自行结束进程、启动第二个实例、更换数据库或修改服务配置。

保留 `prompt_id`。通过 `comfy_wait` 等待并查看当前可用的进度，长任务沿用同一 ID，避免固定长时间 sleep。遇到超时、unknown 或提交结果不明，先核对队列和监控历史，避免重复提交。失败时报告节点和错误。用 `comfy_collect` 的 `save=true` 收取一次，已通过 wait 保存则不重复。只报告实际返回的路径。图片按本地保存日期归入 YYYY-MM-DD，视频、音频按批次分目录。分别使用 FORGE_IMAGE_DIR、FORGE_VIDEO_DIR、FORGE_AUDIO_DIR，缺省使用 FORGE_PLUGIN_WORK_DIR 下的 image、video、audio。
