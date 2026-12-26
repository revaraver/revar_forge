'use strict'
const test=require('node:test')
const assert=require('node:assert/strict')
const {allowed}=require('./public-source.cjs')

test('允许程序代码与必要构建输入，排除本机插件、个人配置、安装备份和密钥',()=>{
  for(const name of ['src/Preferences.jsx','backend/memo.cjs','src/fonts/GoogleSansFlex-OFL.txt','tools/engine/forge-sql.patch','.github/workflows/nightly.yml'])assert.equal(allowed(name),true,name)
  for(const name of ['plugins/a/plugin.json','plugins/private/index.mjs','tools/engine/forge.agent.mjs','tools/engine/magpie-plugins.cjs',
    'src/../plugins/p.js','backend/credentials.local.cjs','backend/.env','src/user.private.js','tools/engine/settings.json',
    'backend/session.sqlite','src/secret.key','revar_forge/backend/daemon.cjs','revar_forge.previous-1/desktop.cjs',
    'revar_forge-data/data/scopes.json','.forge-runtime-signing/ed25519.pkcs8.dpapi','node_modules/pkg/main.js','src\\app.js'])assert.equal(allowed(name),false,name)
})
