'use strict'
const test = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')
const { DatabaseSync } = require('node:sqlite')
const { hermesProjects } = require('./hermes-projects.cjs')

const schema = `
  CREATE TABLE projects(id TEXT PRIMARY KEY, name TEXT, primary_path TEXT, created_at INTEGER, archived INTEGER DEFAULT 0, description TEXT);
  CREATE TABLE project_folders(project_id TEXT, path TEXT, is_primary INTEGER, added_at INTEGER);
  CREATE TABLE project_meta(key TEXT PRIMARY KEY, value TEXT);
  CREATE TABLE discovered_repos(root TEXT PRIMARY KEY, label TEXT, last_seen INTEGER);`

function fixture(t) {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'forge-projects-'))
  t.after(() => fs.rmSync(base, {recursive:true, force:true, maxRetries:4}))
  function dir(...parts) {
    const name = path.join(base, ...parts)
    fs.mkdirSync(name, {recursive:true})
    return name
  }
  const home = dir('profile'), file = path.join(home, 'projects.db')
  function seed(sql = '', ddl = schema) {
    const db = new DatabaseSync(file)
    try { db.exec(ddl + sql) } finally { db.close() }
  }
  return {base, home, file, seed, dir}
}

const key = id => 'hermes-project:' + id
const homeKey = key('__no_project__')
const row = (n, cwd, repo = '', branch = '') => ({id:'hermes:' + n, cwd, updated:n, hermesRepo:repo, hermesBranch:branch})

test('explicit projects own the deepest folder across cwd and repo, including root-only and older multi-folder rows', t => {
  const {home, file, seed} = fixture(t)
  seed(`
    INSERT INTO projects VALUES
      ('p_b','Duplicate',null,3,0,'PRIVATE'), ('p_a','Library',null,1,0,'PRIVATE'),
      ('p_c','Tools','X:/Lab/Tools',2,0,'PRIVATE'), ('p_d','PRIVATE','X:/Lab/Tools/bin',4,1,'PRIVATE');
    INSERT INTO project_folders VALUES
      ('p_a','X:/Lab',0,1), ('p_a','X:/Extra/Café',1,2), ('p_b','x:/lab',1,1),
      ('p_c','X:/Lab/Tools',1,1), ('p_d','X:/Lab/Tools/bin',1,1);
    INSERT INTO project_meta VALUES ('active_id','p_b'), ('private','PRIVATE');
    INSERT INTO discovered_repos VALUES ('X:/PRIVATE','PRIVATE',900);`)
  const before = fs.readFileSync(file)
  const rows = [row(1, 'x:\\LAB\\Books'), row(2, 'X:/Extra/Cafe\u0301/src', 'X:/Lab/Tools'),
    row(3, 'X:/Lab/Tools/bin'), row(4, '', 'x:/LAB/tools/'), row(5, 'X:/Lab/Worktree', 'X:/Lab/Tools')]
  const projects = hermesProjects(home, rows, {workspaceNodeOpen:{p_a:false}, dismissedAutoProjects:['p_c']})
  assert.deepEqual(rows.map(r => r.hermesProject), ['p_a','p_a','p_c','p_c','p_c'].map(key))
  assert.deepEqual(projects.map(p => p.name), ['Duplicate','Tools','Library'])
  assert.deepEqual(projects[2], {key:key('p_a'), name:'Library', cwd:'X:/Extra/Café', home:false, auto:false, closed:true})
  assert.doesNotMatch(JSON.stringify(projects), /PRIVATE/)
  assert.deepEqual(fs.readFileSync(file), before)
  assert.notEqual(rows[1].hermesLane.key, rows[4].hermesLane.key)
})

test('automatic projects use matching cached roots, disambiguate duplicate names and never promote empty discoveries', t => {
  const {home, seed, dir} = fixture(t)
  const east = dir('east', 'app'), west = dir('west', 'app'), plain = dir('notes')
  seed(`INSERT INTO discovered_repos VALUES ('${east.replaceAll("'", "''")}','PRIVATE',9000), ('/unused','PRIVATE',9100);`)
  const rows = [row(3, path.join(east, 'lib')), row(6, '', west, 'develop'), row(5, plain), row(4, east, east)]
  const projects = hermesProjects(home, rows, {workspaceNodeOpen:{[west]:false}})
  assert.deepEqual(projects.map(p => p.name), ['west/app', 'notes', 'east/app'])
  assert.deepEqual(rows.map(r => r.hermesProject), [east, west, plain, east].map(key))
  assert.ok(projects.every(p => p.auto && !p.home))
  assert.equal(projects[0].closed, true)
  assert.equal(rows[0].hermesLane.name, 'main')
  assert.equal(rows[0].hermesLane.key, rows[3].hermesLane.key)
  assert.equal(rows[1].hermesLane.name, 'develop')
  assert.equal(rows[2].hermesLane, undefined)
})

test('Home retains detached, dismissed, filtered and deleted rows while plain workspaces below the data root survive', t => {
  const {home, file, base, dir} = fixture(t)
  const hidden = dir('hidden'), notes = dir('profile', 'notes'), gone = path.join(base, 'gone')
  const rows = [row(1, ''), row(2, '/'), row(3, '/Users'), row(4, '/home'), row(5, home),
    row(6, notes, notes), row(7, notes, gone), row(8, hidden), row(9, gone.replaceAll('\\', '/') + '-other'), row(10, notes)]
  const prefs = {dismissedAutoProjects:[hidden], projectOrder:[notes,'__no_project__'], workspaceNodeOpen:{__no_project__:false}}
  const projects = hermesProjects(home, rows, prefs)
  assert.deepEqual(projects.map(p => p.key), [homeKey, key(notes)])
  assert.equal(projects[0].closed, true)
  assert.ok(rows.slice(0, -1).every(r => r.hermesProject === homeKey && !r.hermesLane))
  assert.equal(rows[9].hermesProject, key(notes))
  assert.equal(fs.existsSync(file), false)
})

test('manual order respects Home, fresh sessions, saved ids, then new empty projects without duplicating rows', t => {
  const {home, seed, dir} = fixture(t)
  const auto = dir('recent'), newer = dir('fresh')
  seed(`INSERT INTO projects(id,name,primary_path,created_at) VALUES
    ('p_a','A','/library/a',1), ('p_b','B','/library/b',2), ('p_c','C','/library/c',3), ('p_d','D',null,4);
    INSERT INTO project_meta VALUES ('active_id','p_d');`)
  const rows = [row(6, auto), row(7, newer), row(5, '/library/b'), row(4, '/library/a'), row(1, '')]
  assert.deepEqual(hermesProjects(home, rows).map(p => p.name), ['主页','D','B','A','C','fresh','recent'])
  const projects = hermesProjects(home, rows, {projectOrder:[auto,'p_a','p_a','missing','__no_project__','p_d']})
  assert.deepEqual(projects.map(p => p.name), ['主页','B','fresh','recent','A','D','C'])
  assert.deepEqual(rows.map(r => r.updated), [6,7,5,4,1])
})

test('checkout lanes preserve branch case, user worktrees, kanban aggregation and saved repo or lane collapse', t => {
  const {home, seed} = fixture(t)
  seed(`INSERT INTO projects(id,name,primary_path) VALUES ('p_a','Studio','/work/web');
    INSERT INTO project_folders VALUES ('p_a','/work/web',1,0),('p_a','/work/api',0,1);`)
  const web = '/work/web', api = '/work/api'
  const rows = [row(1, web, web), row(2, web + '/src', web, 'Main'), row(3, web + '/.worktrees/preview/lib', web),
    row(4, web + '/.worktrees/t_aa1'), row(5, web + '/.worktrees/t_2b/doc', web), row(6, web + '-wt-fix'),
    row(7, api, api, 'feature'), row(8, web, web, 'private')]
  rows[7].hermesMeta = {pinned:true}
  const prefs = {workspaceNodeOpen:{[api]:false, [web + '::branch::main']:false, [web + '/.worktrees/preview']:false}}
  const projects = hermesProjects(home, rows, prefs)
  assert.deepEqual(projects.map(p => p.key), [key('p_a')])
  const lanes = rows.map(r => r.hermesLane)
  assert.ok(lanes.every(l => l.key.startsWith('hermes-lane:')))
  assert.deepEqual(lanes.map(l => l.name), ['main','Main','preview','kanban','kanban','fix','feature','private'])
  assert.deepEqual(lanes.map(l => l.closed), [true,false,true,false,false,false,true,true])
  assert.deepEqual(lanes.map(l => l.repo), ['web','web','web','web','web','web','api','web'])
  assert.equal(lanes[3].key, lanes[4].key)
  assert.notEqual(lanes[0].key, lanes[1].key)
})

test('legacy, unrelated and corrupt stores degrade without changing input databases or losing sessions', t => {
  const {home, file, seed, dir} = fixture(t)
  const plain = dir('drafts'), rows = [row(1, plain), row(2, '')]
  seed('', `CREATE TABLE projects(id TEXT,name TEXT); CREATE TABLE project_folders(project_id TEXT,path TEXT);
    INSERT INTO projects VALUES ('p_a','Drafts'); INSERT INTO project_folders VALUES ('p_a','${plain.replaceAll("'", "''")}');`)
  assert.deepEqual(hermesProjects(home, rows).map(p => p.key), [homeKey, key('p_a')])
  fs.unlinkSync(file)
  seed('', 'CREATE TABLE unrelated(private TEXT)')
  assert.deepEqual(hermesProjects(home, rows).map(p => p.key), [homeKey, key(plain)])
  fs.writeFileSync(file, 'invalid database')
  assert.deepEqual(hermesProjects(home, rows).map(p => p.key), [homeKey, key(plain)])
  assert.deepEqual(rows.map(r => r.hermesProject), [key(plain), homeKey])
  assert.equal(fs.readFileSync(file, 'utf8'), 'invalid database')
})
