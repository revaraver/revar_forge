'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const reference = require('./reference.cjs');

async function project(t) {
  const home = await fs.mkdtemp(path.join(os.tmpdir(), 'forge-reference-'));
  t.after(() => fs.rm(home, {recursive:true,force:true}));
  for (const key of ['HOME','USERPROFILE']) {
    const original = process.env[key];
    process.env[key] = home;
    t.after(() => { if (original === undefined) delete process.env[key]; else process.env[key] = original; });
  }
  const cwd = path.join(home, 'sample');
  await fs.mkdir(path.join(cwd, 'docs'), {recursive:true});
  await fs.writeFile(path.join(cwd, 'docs', '一 页.txt'), 'text');
  return cwd;
}

test('独立版技能链接可解析项目与私有技能，不回退到 Windows 用户技能', async t => {
  const cwd = await project(t), home = path.dirname(cwd), root = path.join(home,'private')
  for (const [key,value] of Object.entries({FORGE_PRIVATE_ROOT:root,FORGE_CONFIG_ROOT:path.join(root,'.omp')})) {
    const old = process.env[key]
    process.env[key] = value
    t.after(()=>{if(old===undefined)delete process.env[key];else process.env[key]=old})
  }
  const link = (cwd,name)=>reference({cwd,resource:'skill',path:name,action:'open'},p=>p.path)
  for (const [dir,name] of [['.agents','project'],['.agent','second'],['.omp','native'],[path.join(root,'.omp','agent'),'private']]) {
    const file = path.resolve(cwd,dir,'skills',name,'SKILL.md')
    await fs.mkdir(path.dirname(file),{recursive:true})
    await fs.writeFile(file,'sample')
    assert.equal(await link(cwd,name),file)
  }
  const other = path.join(home,'.agents','skills','other')
  await fs.mkdir(other,{recursive:true})
  await fs.writeFile(path.join(other,'SKILL.md'),'external')
  for (const base of [home,cwd]) await assert.rejects(link(base,'other'),/未在项目/)
})
test('本地文件和目录按输入顺序返回，共用项目名前缀与家目录规则', async t => {
  const cwd = await project(t);
  const file = 'docs/一 页.txt';
  const paths = ['missing',file,'docs',path.resolve(cwd,file),'sample/'+file,'~/sample/'+file,file+'/child',file];
  assert.deepEqual(await reference.probe({cwd,paths}), [false,true,true,true,true,true,false,true]);
  const absolute = path.resolve(cwd,file);
  assert.deepEqual(await reference.probe({cwd,paths,fullPaths:true}), [false,absolute,path.join(cwd,'docs'),absolute,absolute,absolute,false,absolute]);
  assert.deepEqual(await reference.probe({cwd,paths:['sample/'+file,'~/sample/'+file,'out/../Compare.jpg'],resolveOnly:true}),
    [absolute,absolute,path.join(cwd,'Compare.jpg')]);
  await fs.mkdir(path.join(cwd, 'sample'));
  assert.deepEqual(await reference.probe({cwd,paths:['sample','sample/'+file]}), [true,false]);
});

test('单段项目名不能回退为项目本身，实际存在同名文件时仍可匹配', async t => {
  const cwd = await project(t);
  const paths = ['sample','sample/'];
  assert.deepEqual(await reference.probe({cwd,paths}), [false,false]);
  await assert.rejects(reference({cwd,path:'sample',action:'open'}, () => assert.fail('不应打开项目目录')), /找不到/);
  await fs.writeFile(path.join(cwd,'sample'), 'local');
  assert.deepEqual(await reference.probe({cwd,paths:['sample']}), [true]);
});

test('网络、设备、通配和非法输入均在 stat 前拒绝，包含非法工作目录', async t => {
  const cwd = await project(t);
  const stat = t.mock.method(fs,'stat',async () => ({isFile:()=>true}));
  const paths = ['//server/share','\\\\server\\share','\\\\?\\C:\\test','\\\\.\\pipe\\name','\\Device\\HarddiskVolume1',
    'docs/NUL.txt','COM1','docs/*.txt','d?cs/a','[ab]/a','{a,b}/d','https://example.org','local://file',
    'file://server/share','ssh://host/path','C:relative','a.txt:stream','x\0y','',null,{},3];
  assert.deepEqual(await reference.probe({cwd,paths}), paths.map(() => false));
  for (const base of ['//server/sample','\\\\.\\pipe\\sample','https://host/sample']) {
    assert.deepEqual(await reference.probe({cwd:base,paths:['sample/file']}),[false]);
  }
  assert.equal(stat.mock.callCount(),0);
});

test('限制批量与并发，一条无法访问不影响其余结果，忽略非常规文件', async t => {
  const cwd = await project(t);
  let pending=0, peak=0;
  const stat = t.mock.method(fs,'stat',async dest => {
    peak=Math.max(peak,++pending);
    await new Promise(resolve=>setImmediate(resolve));
    pending--;
    const name=path.basename(dest);
    if (name==='13') throw Object.assign(Error('denied'),{code:'EACCES'});
    return {isFile:()=>name!=='42',isDirectory:()=>false};
  });
  const paths=Array.from({length:70},(_,i)=>String(i));
  assert.deepEqual(await reference.probe({cwd,paths}),paths.slice(0,64).map(name=>!['13','42'].includes(name)));
  assert.equal(stat.mock.callCount(),64);
  assert.ok(peak<=8);
});

test('正文和行内代码不会把单独文件名、斜杠词组或算式变成链接', async () => {
  const {references} = await import('../src/references.mjs');
  const urls = (value,mode) => {
    const parts=references(value,mode);
    assert.equal(parts.map(p=>p.value).join(''),value);
    return parts.filter(p=>p.url).map(p=>p.url);
  };
  for(const mode of ['text','code']) {
    for(const value of ['girl3_final.png','girl3_draw_bgm.mp4','README','"girl3_drawn.png"','阴影/高光/腮红细化','对应坐标/笔触','read/write','image/png','3*4/2','24/60','工具/设置']) {
      assert.deepEqual(urls(value,mode),[],value);
    }
    for(const value of ['C:/Users/example/tmp/girl3/','girl3/draw3.py','./文档/说明.md:2','../src/','https://example.org/a','local://notes.txt','agent://test','src/**/*.js']) {
      assert.deepEqual(urls(value,mode),[value],value);
    }
  }
  assert.deepEqual(urls('girl3_final.png','path'),['girl3_final.png']);
  assert.deepEqual(urls('C:/Users/example/tmp/girl3/ girl3_final.png'),['C:/Users/example/tmp/girl3/']);
});
