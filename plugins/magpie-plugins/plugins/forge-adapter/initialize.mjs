import { initialize } from './configure.mjs'

export async function ForgeAdapter(_input, options) {
  initialize(import.meta.dir, options)
  return {}
}
