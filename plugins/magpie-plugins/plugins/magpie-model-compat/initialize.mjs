import { initialize } from '../forge-adapter/configure.mjs'

export async function ModelCompatibility(_input, options) {
  initialize(import.meta.dir, options)
  return {}
}
