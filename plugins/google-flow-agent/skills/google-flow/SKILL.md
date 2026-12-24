---
name: google-flow
description: 使用已安装的 flow-mcp 在 Google Flow 中排队生成和收取媒体。
---

默认使用与 Forge 工程同级的 flow-mcp/dist/index.js。可用 FORGE_FLOW_ENTRY 指定其他绝对路径。必须提供 FORGE_PLUGIN_WORK_DIR。专用浏览器配置保存在工作目录下的 flow-mcp。Studio 与 MCP 必须使用相同的工作目录、输出配置和端口。端口优先采用 FORGE_SERVICE_PORT，其次 FLOW_MCP_PORT，默认 8787。不同工作目录应使用不同端口。登录由用户在专用浏览器中完成。

一个服务实例只有一个输出根。FORGE_FLOW_MEDIA 可取 video（默认）、image 或 audio，分别选用 FORGE_VIDEO_DIR、FORGE_IMAGE_DIR、FORGE_AUDIO_DIR，未配置时使用工作目录下相应子目录。混合任务也共用该根。更改后重新加载并用 flow_status 核对 output_root、登录状态和队列。

先确认素材允许上传、项目、分辨率和额度上限。查看实际工具清单与报价后再调用 flow_generate，明确 max_credits，保留任务 ID。用 flow_wait 继续已有任务，超时先查状态再决定重试。报告实际产物路径和未完成的镜头。
