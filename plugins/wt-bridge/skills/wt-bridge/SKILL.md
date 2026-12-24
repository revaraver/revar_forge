---
name: wt-bridge
description: 通过本机独立 WT Bridge 服务查看和协调已授权的 Windows Terminal 窗格。
---

需要 Windows Terminal、PATH 中的 Python 3 和独立部署的 WT Bridge。将 FORGE_WT_ENTRY 设为其 mcp_server.py 绝对路径，同目录应具备配套控制模块。FORGE_PLUGIN_WORK_DIR 决定入口工作目录。外部服务内部的 Python、终端、注册目录仍需由其安装者配置。

用 wt_list 识别窗格，核对归属和目录。需要新任务时用 wt_open 创建独立窗格，显式指定本次工作目录，记录完整 pane_id。用 wt_read 按需读取少量输出。仅向本次创建且确认空闲的窗格发送获准执行的命令，确认目标与文本后再提交。不要操作无关窗格。完成后核对退出状态及文件，只在请求关闭时关闭本次创建的窗格。
