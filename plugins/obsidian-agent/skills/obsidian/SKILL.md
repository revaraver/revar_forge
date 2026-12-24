---
name: obsidian
description: 通过本机 Obsidian MCP 查询和编辑授权笔记。
---

启用支持 MCP 的 Local REST API 服务。由运行环境提供 OBSIDIAN_API_KEY，端口默认 27123，可通过 FORGE_OBSIDIAN_PORT 设置。仅使用本机回环地址的 /mcp/。鉴权失败时提示检查运行环境，避免在对话、参数或清单中填写密钥。

依据实际工具清单，先检索笔记标题、标签或双链，确认库和相对路径。读取目标段落并核对重名标题。编辑时优先使用标题定位和局部修改，保留 frontmatter、链接与附件引用。写入后重新读取目标段落并报告修改位置。
