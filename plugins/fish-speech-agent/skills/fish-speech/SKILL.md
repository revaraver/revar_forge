---
name: fish-speech
description: 使用本机 Fish Speech 合成授权音色的单句或分角色对白，输出 WAV 与时间线。
---

连接已启动的 Fish Speech HTTP 服务，默认本机端口 8080，允许用 FORGE_FISH_PORT 指定端口。音频写入 FORGE_AUDIO_DIR，缺省使用 FORGE_PLUGIN_WORK_DIR 下的 audio。

先调用 fish_voices 检查 reference_ids。仅使用获授权的参考音色，未选择音色时可省略 reference_id 交给服务使用默认音色。通过 fish_tts 传入 text 和可选 reference_id 试读一句，核对发音、语速和角色对应关系。

批量时按剧情顺序给 fish_batch_dialogue 传 lines 数组，每项使用同样的字段，每批最多 50 句，每句最多 2000 字。按预期合成时间拆成较小批次。timeline.json 记录 file、start_ms 和 duration_ms，不含额外静音。检查总时长和首尾音频后再交给剪辑。不要将失败的批次当作已有文件。
