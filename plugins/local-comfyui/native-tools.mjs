import { tool } from './stdio.mjs'
import { hasLocalNative, loadLocalNative } from './native-bridge.mjs'

const text = { type: 'string' }, prompt = { ...text, minLength: 1 }, flag = { type: 'boolean' }
const num = (minimum, maximum) => ({ type: 'number', minimum, maximum })
const int = (minimum, maximum) => ({ ...num(minimum, maximum), type: 'integer' })
const one = (...values) => ({ ...text, enum: values })
const dry_run = { ...flag, description: '仅解析和检查，不返回或生成媒体' }

// Local-only extension points; the public entry resolves to a stub when these are unavailable.
export function localTools() {
  if (!hasLocalNative) return []
  const run = async (engine, kind, args) => (await loadLocalNative()).nativeRun(engine, kind, args)
  return [
    tool('comfy_sdcpp_video', 'stable-diffusion.cpp 原生视频。宽高须为 32 的倍数，LTX 2.5 帧数为 8n+1，Wan 2.2 为 4n+1 且最多 97 帧。', {
      dry_run, width: int(32, 4096), height: int(32, 4096), prompt, mode: one('ltx25_i2v', 'wan22_i2v'), steps: int(1, 150),
      seed: int(0, 2147483647), frames: int(5, 361), first_frame: prompt, last_frame: prompt, cache: flag,
    }, ['mode', 'prompt'], a => run('sdcpp', 'video', a)),
    tool('comfy_anime4k', 'Anime4K CUDA 图片或视频超分；input 为授权媒体绝对路径或 ComfyUI 输入名。', {
      dry_run, input: prompt, preset: one('pure_ul', 'pure_ul_cas', 'mode_c_ul', 'mode_b_ul', 'mode_b_ul_cas',
        'mode_a_ul', 'mode_ca_ul', 'mode_bb_ul', 'mode_aa_ul'), width: int(0, 8192), height: int(0, 8192),
      cas_strength: num(0, 1), batch_size: int(1, 8),
    }, ['input'], a => run('anime4k', 'image', a)),
    tool('comfy_native_cache', '查询原生引擎 RAM 缓存和守卫。release 释放指定槽位，all 释放全部空闲缓存。', {
      action: one('status', 'release'), slot: one('minimax_image', 'minimax_video', 'ltx25_video', 'all'),
    }, [], async a => (await loadLocalNative()).nativeCache(a)),
  ]
}
