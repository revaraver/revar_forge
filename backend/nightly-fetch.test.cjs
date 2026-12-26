'use strict'
const {test}=require('node:test')
const assert=require('node:assert/strict')
const fs=require('node:fs/promises'),os=require('node:os'),path=require('node:path')
const {generateKeyPairSync,createHash,sign}=require('node:crypto')
const {nightlyBytes,baseBytes,verifyNightly,verifyManifest,verifyBase,fetchNightly,fetchNightlyBase,
  nightlyBase,compareVersions,isVersion,BASE_FILE}=require('./update-fetch.cjs')
const {downloadSteps,cachedBase}=require('./update-stage.cjs')
const stable=generateKeyPairSync('ed25519'),preview=generateKeyPairSync('ed25519')
const sha=data=>createHash('sha256').update(data).digest('hex')
const signed=(key,encode,fields)=>({...fields,signature:sign(null,encode(fields),key.privateKey).toString('base64')})
const version='0.4.1-nightly.101',from='0.4.0'
const input=Buffer.from('Stable business files'),patch=Buffer.from('Independent preview')
const base=signed(stable,baseBytes,{version:from,file:BASE_FILE,size:input.length,sha256:sha(input)})
const manifest=signed(preview,nightlyBytes,{version,from,commit:'a'.repeat(40),file:`revar_forge-v${version}-windows-x64.delta`,
  size:patch.length,sha256:sha(patch),baseSha256:base.sha256,baseSize:base.size,notes:'预览版说明'})
const options={publicKey:stable.publicKey,nightlyKey:preview.publicKey,signal:new AbortController().signal}

test('Nightly 与正式版本排序独立，拒绝非规范序号、越级基线和通道签名混用',()=>{
  assert.equal(isVersion(version),false)
  assert.equal(nightlyBase(version),from)
  assert.equal(compareVersions(version,'0.4.1-nightly.99'),1)
  assert.equal(compareVersions(version,from),1)
  assert.equal(compareVersions(version,'0.4.1'),-1)
  for(const v of ['0.4.1-nightly.0','0.4.1-nightly.09','0.4.0-nightly.2','0.4.1-nightly.-1','0.4.1-nightly.2/../'])assert.throws(()=>compareVersions(v,from))
  assert.equal(verifyNightly(manifest,preview.publicKey),manifest)
  assert.throws(()=>verifyManifest(manifest,preview.publicKey))
  assert.throws(()=>verifyNightly(manifest,stable.publicKey))
  const {notes,...stripped}=manifest
  assert.throws(()=>verifyNightly(stripped,preview.publicKey),/签名/)
  assert.throws(()=>verifyNightly({...manifest,notes:' '},preview.publicKey),/说明/)
  assert.throws(()=>verifyNightly({...manifest,notes:'测'.repeat(4096)},preview.publicKey),/说明/)
  const legacy=signed(preview,nightlyBytes,stripped)
  assert.equal(verifyNightly(legacy,preview.publicKey),legacy)
  assert.throws(()=>verifyNightly({...legacy,notes},preview.publicKey),/签名/)
  assert.throws(()=>verifyBase(base,preview.publicKey))
  for(const change of [{commit:'b'.repeat(40)},{baseSha256:'c'.repeat(64)},{baseSize:20},{from:'0.3.8'},{file:'../a.delta'}]){
    assert.throws(()=>verifyNightly({...manifest,...change},preview.publicKey))
  }
  assert.throws(()=>verifyNightly(signed(preview,nightlyBytes,{...manifest,from:'0.3.8'}),preview.publicKey))
})

test('首次使用正式业务基线，重复下载复用，损坏重取，返回正式版只信任正式签名',async t=>{
  const dataDir=await fs.mkdtemp(path.join(os.tmpdir(),'forge-nightly-fetch-'))
  t.after(()=>fs.rm(dataDir,{recursive:true,force:true}))
  const urls=[],url='https://github.com/revaraver/revar_forge/releases/download/'
  const fetch=async address=>{
    urls.push(address.slice(url.length))
    const content=new Map([['nightly/nightly-v2.json',JSON.stringify(manifest)],[`v${from}/nightly-base.json`,JSON.stringify(base)],
      [`v${from}/${BASE_FILE}`,input],[`nightly/${manifest.file}`,patch]]).get(address.slice(url.length))
    return new Response(content,{status:content?200:404})
  }
  assert.deepEqual(await fetchNightly({...options,fetch}),manifest)
  assert.deepEqual(await fetchNightlyBase({...options,fetch,version:from}),base)
  assert.equal(await fetchNightly({...options,fetch:async()=>new Response(null,{status:404})}),null)
  async function run(step){
    const work=await fs.mkdtemp(path.join(dataDir,'work-'))
    urls.length=0
    let total=0
    await downloadSteps({...options,steps:[step],dataDir,work,fetch,progress:n=>{total=n}})
    assert.deepEqual(await fs.readFile(path.join(work,step.file)),step===base?input:patch)
    return total
  }
  assert.equal(await run(manifest),patch.length+input.length)
  assert.deepEqual(urls,[`v${from}/${BASE_FILE}`,`nightly/${manifest.file}`])
  assert.equal(await run(manifest),patch.length)
  assert.deepEqual(urls,[`nightly/${manifest.file}`])
  await fs.writeFile(path.join(dataDir,`nightly-base-${base.sha256}.delta`),Buffer.alloc(input.length))
  assert.equal(await cachedBase(dataDir,manifest),false)
  assert.equal(await run(manifest),patch.length+input.length)
  assert.equal(await run(base),input.length)
  assert.deepEqual(urls,[])
})
