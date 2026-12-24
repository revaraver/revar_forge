// Preload only for the pinned upstream build-binary.ts process. The OAuth
// client in packages/ai is approved for OMP alone (packages/ai/LICENSE).
import path from 'node:path'

const output = process.env.FORGE_ENGINE_CANDIDATE
if (!output || !path.isAbsolute(output)) throw Error('缺少独立的候选引擎输出位置')
const original = Bun.build
Bun.build = async options => {
  if (!options.compile) return original(options)
  if (typeof options.compile !== 'object' || !options.entrypoints?.some(file => file.endsWith('cli.ts'))) {
    throw Error('未识别的 OMP 编译入口')
  }
  let excluded = false
  const distribution = {
    name: 'forge-distribution',
    setup(build) {
      build.onLoad({filter: /[\\/]registry[\\/]oauth[\\/]google-ai-ultra\.ts$/}, () => {
        excluded = true
        return {loader:'js', contents:`
          async function unavailable() {
            throw new Error('revar_forge 发行版不提供 Google AI Ultra 专用登录。请使用自己的 Google API 密钥或其他已配置的模型服务。')
          }
          export { unavailable as loginGoogleAiUltra, unavailable as refreshGoogleAiUltra, unavailable as signOutGoogleAiUltra }
        `}
      })
    }
  }
  const result = await original({...options, plugins:[distribution, ...options.plugins],
    compile:{...options.compile, outfile:output}})
  if (!excluded) throw Error('未能确认已排除 OMP 专用 OAuth 模块，不能发布')
  console.log('已从发行版编译输入排除 Google AI Ultra 专用 OAuth 模块')
  return result
}
