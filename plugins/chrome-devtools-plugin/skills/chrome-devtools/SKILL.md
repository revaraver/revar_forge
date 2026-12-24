---
name: chrome-devtools
description: 在隔离 Chrome 中复现页面问题，检查无障碍、控制台与加载性能。
---

使用 chrome-devtools 服务。入口从 PATH 对应的 npm 全局安装中解析，也可将 FORGE_CHROME_DEVTOOLS_ENTRY 指向已安装的 chrome-devtools-mcp 的 JS bin。启动使用独立临时浏览器配置，关闭使用统计和 CrUX。仅检查用户指定的页面，优先使用本地测试页。

1. 通过 list_pages 和 select_page 确认目标，必要时 new_page 打开指定地址。记录视口和复现步骤。用 take_snapshot 找到元素的角色、名称和 UID，页面变化后重新获取快照。
2. 对交互问题，一次只执行一个点击或键盘动作。比较前后快照、焦点顺序、可访问名称、错误提示及 list_console_messages。用 take_screenshot 核对视觉结果，避免采集隐私内容。
3. 对加载慢的问题，用 performance_start_trace 记录一次可复现的加载，再用 performance_stop_trace 结束。按返回的 insight 名称查询 performance_analyze_insight，将 LCP 的资源等待、下载和渲染延迟分开。固定视口和缓存条件重复测量，报告中位数和可复核证据。
4. 仅关闭本次创建的页面。若版本缺少某工具，说明缺项及无法验证的结论。
