---
name: director-hub
description: 为视频创作建立独立计划，按阶段拆分镜头并复用经确认的制作经验。
---

将 FORGE_PLUGIN_WORK_DIR 设为项目专用目录。工具仅使用其下 director-hub 的 sessions 和 entries，计划相互隔离，经验在同一工作目录内共享。

1. kb_start 需要 mode 与 goal。新方向用 explore，已授权参考的拆解用 clone，已有方案复用用 reuse。记录 session_id 并按该 ID 区分并行方案。
2. kb_lookup 可按 query 或 category 检索，先判断命中项的设备、画幅、素材和授权是否适用。
3. 向 kb_stage 传相同的 session_id 和 S0 到 S7 的 stage_id。根据返回任务列出镜号、时长、动作、声音、对应文件、验收条件，先验证一个难点镜头。阶段指导不会自动生成素材或推进状态。
4. 经确认后用 kb_learn 写入 category、title 与 content。分类取 source、pitfall、recipe 或 style，注明适用条件和证据，不写凭据或无关个人信息。用返回的 ID 再查一次。

Forge 导演台和上述工具共用同一工作目录下的计划与经验。网页点击“刷新工作区”可查看工具刚写入的内容。不要将旧版知识库当作当前工作目录或自动导入旧数据。
