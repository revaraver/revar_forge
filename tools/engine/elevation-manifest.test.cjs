'use strict'
const {test}=require('node:test')
const assert=require('node:assert/strict')
const fs=require('node:fs')
const os=require('node:os')
const path=require('node:path')
const {executionLevel,requireAdministrator}=require('./elevation-manifest.cjs')

// Independently compare every resource by type, name and language. Only read
// the headers and .rsrc section of the temporary Electron copy.
function resources(file){
  const fd=fs.openSync(file,'r')
  function read(offset,size){
    const bytes=Buffer.allocUnsafe(size)
    assert.equal(fs.readSync(fd,bytes,0,size,offset),size)
    return bytes
  }
  try{
    const pe=read(0,64).readUInt32LE(60)
    const header=read(pe,24)
    const sections=read(pe+24+header.readUInt16LE(20),40*header.readUInt16LE(6))
    const offset=sections.indexOf('.rsrc\0')
    assert.ok(offset>=0)
    const base=sections.readUInt32LE(offset+12)
    const data=read(sections.readUInt32LE(offset+20),sections.readUInt32LE(offset+16))
    const entries=new Map()
    function walk(at,key){
      const count=data.readUInt16LE(at+12)+data.readUInt16LE(at+14)
      for(let i=0;i<count;i++){
        const entry=at+16+i*8,id=data.readUInt32LE(entry),target=data.readUInt32LE(entry+4)
        const pos=id&0x7fffffff
        const name=id>>>31?'@'+data.toString('utf16le',pos+2,pos+2+2*data.readUInt16LE(pos)):id
        const child=key+'/'+name
        if(target>>>31)walk(target&0x7fffffff,child)
        else{
          const start=data.readUInt32LE(target)-base
          entries.set(child,data.subarray(start,start+data.readUInt32LE(target+4)))
        }
      }
    }
    walk(0,'')
    return entries
  }finally{fs.closeSync(fd)}
}

test('仅修改 Electron 临时副本的执行级别，保留清单其他内容和全部资源，重复调用不写入',{skip:process.platform!=='win32'},t=>{
  const dir=fs.mkdtempSync(path.join(os.tmpdir(),'forge-manifest-'))
  t.after(()=>fs.rmSync(dir,{recursive:true,force:true}))
  const file=path.join(dir,"测试 & 'Forge'.exe")
  fs.copyFileSync(path.resolve(__dirname,'../../win-runtime/revar_forge.exe'),file)
  assert.equal(executionLevel(file),'asInvoker')
  const expected=resources(file)
  const manifests=[...expected.keys()].filter(key=>key.startsWith('/24/1/'))
  assert.ok(manifests.length)
  for(const key of manifests)expected.set(key,Buffer.from(expected.get(key).toString().replace('asInvoker','requireAdministrator')))
  assert.equal(requireAdministrator(file),'requireAdministrator')
  assert.equal(executionLevel(file),'requireAdministrator')
  const actual=resources(file)
  assert.deepEqual([...actual.keys()].sort(),[...expected.keys()].sort())
  for(const [key,bytes] of expected)assert.ok(actual.get(key).equals(bytes),key)
  fs.utimesSync(file,1,1)
  requireAdministrator(file)
  assert.equal(fs.statSync(file).mtimeMs,1000)
})
