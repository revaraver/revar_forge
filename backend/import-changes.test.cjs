'use strict'
const {test}=require('node:test'),assert=require('node:assert/strict'),fs=require('node:fs'),os=require('node:os'),path=require('node:path')
const {DatabaseSync}=require('node:sqlite')
const {importChanges}=require('../tools/engine/import-changes.cjs')
test('按会话复制变更与产物，保留项目保护范围，排除无关快照并拒绝覆盖',t=>{
  const dir=fs.mkdtempSync(path.join(os.tmpdir(),'forge-changes-'))
  const init=name=>{
    const file=path.join(dir,name),db=new DatabaseSync(file)
    db.exec(`PRAGMA journal_mode=WAL; CREATE TABLE revisions(id INTEGER,project TEXT,sid TEXT,old TEXT,new TEXT);
      CREATE TABLE artifacts(sid TEXT,project TEXT); CREATE TABLE scopes(project TEXT,sid TEXT); CREATE TABLE blobs(digest TEXT,bytes BLOB)`)
    return {file,db}
  }
  const a=init('a'),b=init('b')
  t.after(()=>{a.db.close();b.db.close();fs.rmSync(dir,{recursive:true,force:true})})
  a.db.exec(`INSERT INTO revisions VALUES(32,'project','a','old','new'),(33,'else','b',NULL,'other');
    INSERT INTO artifacts VALUES('a','project'),('b','else');INSERT INTO scopes VALUES('project',''),('project','a'),('else','');
    INSERT INTO blobs VALUES('old',x'01'),('other',x'02')`)
  assert.throws(()=>importChanges(a.file,b.file,['a']),/缺少/)
  a.db.exec(`INSERT INTO blobs VALUES('new',x'03')`)
  assert.deepEqual(importChanges(a.file,b.file,['a']),{scopes:2,blobs:2,revisions:1,artifacts:1})
  assert.equal(b.db.prepare('SELECT id FROM revisions').get().id,32)
  assert.throws(()=>importChanges(a.file,b.file,['b']),/已有/)
  assert.equal(a.db.prepare('SELECT count(*) n FROM revisions').get().n,2)
})
