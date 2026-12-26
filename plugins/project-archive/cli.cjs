'use strict'
const fs = require('node:fs')
const { execute } = require('./catalog.cjs')
if (['-h','--help'].includes(process.argv[2])) {
  console.log(`node cli.cjs '{"action":"list"}'   或从标准输入传入 JSON
list 可按 query / path / parentId / policy / status / kind / missing / current 过滤
get、history、preview 传 id。preview 只生成备份清单
register 传 name、path。create 传 name，可指定 folder 相对目录
可选 id、parentId、kind、tags、description、entry、status、version、source
update、policy、archive 均需 get 返回的 id 和 revision
policy 选择 local / snapshot / github，后两者可设 include、exclude，github 还需 repo
archive 按已登记策略执行，可传 note、status、version`)
} else {
  try {
    const raw=process.argv[2] ?? fs.readFileSync(0,'utf8')
    const output=execute(JSON.parse(raw.replace(/^\uFEFF/,'')))
    process.stdout.write(JSON.stringify(output)+'\n')
    if(output.ok===false) process.exitCode=1
  } catch(error) {
    console.error(JSON.stringify({ok:false,error:error instanceof SyntaxError?'JSON 格式错误':error.message}))
    process.exitCode=1
  }
}
