'use strict'
const fs = require('node:fs')
const path = require('node:path')
const {createHash} = require('node:crypto')

const agent = 'home/.omp/agent'
const daemons = 'home/.omp/run/daemons'
const profileName = 'omp.browser.headless.profile'
const local = 'home/AppData/Local'
const groupsByDir = new Map([
  ['', ['other', '其他文件', '独立数据目录中的其他文件。']],
  ['data', ['data', '其他业务数据', '配置、插件、桌面状态与压缩记录等。']],
  ['data/runtime', ['runtime', '运行工作副本', '含会话与附件，由后台同步后按占用情况回收。']],
  ['data/search-index', ['search-index', '外部来源搜索索引', '仅含本地检索所需的对话信息和可见正文，可在搜索索引中按来源清理。']],
  ['home', ['tools', '工具环境', '独立环境中的工具、依赖和本地缓存。']],
  ['home/.omp', ['omp', 'OMP 配置与运行数据', '扩展、技能、日志及独立浏览器资料等。']],
  [`${agent}/resources`, ['resources', '模型资源', '本地模型及配套资源。']],
  [`${agent}/sessions`, ['sessions', '旧版会话', '迁移时冻结的会话原件，保留以供核对和恢复。']],
  [`${agent}/blobs`, ['blobs', '旧版附件', '旧版会话引用的原始文件（blobs）。']],
  ['workspace', ['workspace', '工作目录', '含项目文件、产物和 .cache，可能存有唯一副本。']],
  ['backups', ['backups', '备份', '按目录列出，仅供查看，可能是仅存的副本。']],
])
const databases = {
  conversations:['conversations', '对话库', '对话数据库及其预写日志和共享内存文件。'],
  changes:['changes', '变更库', '文件快照、恢复点和项目规则，含数据库日志。'],
}
const fixed = new Map([
  [`${local}/NVIDIA/DXCache`, ['nvidia-dx', 'NVIDIA DXCache', 'DirectX 着色器缓存，使用时会重新编译。']],
  [`${local}/NVIDIA/GLCache`, ['nvidia-gl', 'NVIDIA GLCache', 'OpenGL 着色器缓存，使用时会重新编译。']],
  [`${local}/npm-cache/_cacache`, ['npm', 'npm 下载缓存', '仅清理包内容缓存，再次安装时可能需要联网。']],
])
const defaultCaches = new Set(['Cache','Code Cache','GPUCache','DawnGraphiteCache','DawnWebGPUCache'])
const profileCaches = new Set(['GPUPersistentCache','GrShaderCache','ShaderCache','GraphiteDawnCache'])
const browserNote = '仅清理网页、代码与图形缓存，保留登录、草稿和历史。'
const idleMs = 30 * 60 * 1000
const reviewMinBytes = 64 * 1024 * 1024

// Match only the first stem below a session bucket. Nested journals belong to
// that stem, and a leftover side directory without its main journal is excluded.
const runtimeStem = /^(data\/runtime\/sessions\/[^/]+\/[^/]*([a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}))(\.jsonl$|\/)/i
function runtimeTotals(stems) {
  const totals = new Map()
  for (const {id,main,bytes,files} of stems.values()) {
    if (!main) continue
    const row = totals.get(id)
    if (row) {
      row.bytes += bytes
      row.files += files
    } else totals.set(id,{id,bytes,files})
  }
  return [...totals.values()].sort((a,b)=>b.bytes-a.bytes)
}

function entry(dir, [id,label,note]) {
  return {id,label,note,path:dir,bytes:0,files:0}
}
function add(row, bytes) {
  row.bytes += bytes
  row.files++
}
function stamp(stat) {
  return `${stat.dev}:${stat.ino}:${stat.mode}:${stat.size}:${stat.mtimeNs}:${stat.ctimeNs}`
}
// lstat excludes junctions and symlinks. Resolve ancestors again before unlinking.
function ordinary(file, deleting=false) {
  const stat = fs.lstatSync(file,{bigint:true})
  if (!stat.isDirectory() && !(stat.isFile() && stat.nlink === 1n)) return null
  if ((stat.isDirectory() || deleting) && path.relative(file,fs.realpathSync.native(file))) return null
  return stat
}

// A clean request traverses only the permitted branches. Check the entire selected
// browser profile for activity, including writes outside its cache directories.
function inventory(root, routes) {
  if (!path.isAbsolute(root)) throw Error('需要独立数据目录的绝对路径')
  root = path.resolve(root)
  const base = ordinary(root)
  if (!base?.isDirectory()) throw Error('独立数据目录不可使用链接')
  const groups = new Map(), caches = [], backups = [], review = [], stems = new Map()
  const cutoff = Date.now() - idleMs
  const ancestors = [base]
  let skipped = 0, totalBytes = 0, legacyCache, desktopCache

  function groupFor(dir, spec) {
    const id = spec[0]
    if (!groups.has(id)) groups.set(id,entry(dir,spec))
    return groups.get(id)
  }
  function skip(cache, profile) {
    skipped++
    if (cache) cache.row.blocked = '缓存含链接、特殊文件或无法读取的内容，已保护。'
    if (profile) profile.blocked = '浏览器资料含链接或无法完整检查，已保护。'
  }
  function startCache(file, spec, profile) {
    const row = entry(file,spec)
    const hash = createHash('sha256').update(JSON.stringify([root,row.id]))
    for (const s of ancestors) hash.update(`/${s.dev}:${s.ino}`)
    const cache = {row,hash,profile,files:routes ? [] : null}
    caches.push(cache)
    return cache
  }
  function walk(dir, rel, group, detail, profile, cache) {
    let names
    try { names = fs.readdirSync(dir) } catch (error) {
      if (!error.code) throw error
      return skip(cache,profile)
    }
    if (cache || profile && (rel === profile.base || rel === profile.base+'/Default')) names.sort()
    for (const name of names) {
      const key = rel ? `${rel}/${name}` : name
      if (routes && !profile && !cache && !routes.has(key)) continue
      const file = path.join(dir,name)
      // Chromium may use a dangling symlink for SingletonLock. Its name alone
      // is enough to protect the profile, even if enumeration reaches it last.
      if (profile?.id && rel === profile.base && (name === 'lockfile' || name === 'SingletonLock')) profile.locked = true
      let current = cache
      if (fixed.has(key)) current = startCache(file,fixed.get(key))
      // One selection per isolated browser, with a strict allowlist at each depth.
      // The profile path is only for revealing the containing directory.
      if (profile && ((rel === profile.base && (profileCaches.has(name) || profile.desktop && defaultCaches.has(name))) ||
                      (rel === profile.base+'/Default' && defaultCaches.has(name)))) {
        if (profile.id) {
          current = profile.cache ??= startCache(profile.dir,
            [`browser-${profile.id}`, `无头浏览器缓存 · ${profile.id}`, browserNote],profile)
        } else if (profile.desktop) {
          current = desktopCache ??= startCache(path.join(root,'data','desktop'),
            ['desktop','桌面端缓存','桌面应用及内嵌浏览器的网页、代码与图形缓存。'])
        } else {
          current = legacyCache ??= startCache(path.join(root,local),
            ['legacy-browsers','其他浏览器缓存','独立环境中 Chrome 和 WebView2 的网页、代码与图形缓存。'])
        }
      }
      let stat
      try { stat = ordinary(file) } catch (error) {
        if (!error.code) throw error
      }
      if (!stat || (current !== cache && !stat.isDirectory())) {
        skip(current,profile)
        continue
      }
      if (current) current.hash.update(JSON.stringify([key,stamp(stat)]))
      if (stat.isDirectory()) {
        let childProfile = profile, childDetail = detail
        if (name === profileName && rel.startsWith(daemons+'/')) {
          const id = rel.slice(daemons.length+1)
          if (/^[a-fA-F0-9]{16}$/.test(id)) childProfile = {id,base:key,dir:file}
        } else if (key === 'data/desktop' || key === 'data/desktop/Partitions/forge-web') {
          childProfile = {base:key,desktop:true}
        } else if (!current && (key === `${local}/Google/Chrome/User Data` || name === 'EBWebView' && rel.startsWith(local+'/'))) {
          childProfile = {base:key}
        }
        if (rel === 'backups') {
          childDetail = entry(file,['backup-'+createHash('sha256').update(name).digest('hex'),name,'保留备份，仅打开所在目录。'])
          backups.push(childDetail)
        } else if (!detail && (rel === 'workspace/.cache' ||
                   (name === 'bin' || name === 'obj') && /^workspace(?:\/[^/]+)?$/.test(rel))) {
          const label = key.slice('workspace/'.length)
          const note = rel === 'workspace/.cache' ? '可能包含工具链或实验的唯一副本，请核对用途。' : '可能包含构建产物或手工放入的文件，请确认可重新构建。'
          childDetail = entry(file,['review-'+createHash('sha256').update(label).digest('hex'),label,note])
          review.push(childDetail)
        }
        const spec = groupsByDir.get(key)
        ancestors.push(stat)
        walk(file,key,spec ? groupFor(file,spec) : group,childDetail,childProfile,current)
        ancestors.pop()
        continue
      }
      const bytes = Number(stat.size)
      const db = rel === 'data' && /^(conversations|changes)\.sqlite(?:-wal|-shm|-journal)?$/.exec(name)
      add(db ? groupFor(dir,databases[db[1]]) : group,bytes)
      totalBytes += bytes
      if (group.id === 'runtime') {
        const match = runtimeStem.exec(key)
        if (match) {
          const [,stem,id,suffix] = match
          if (!stems.has(stem)) stems.set(stem,{id:id.toLowerCase(),bytes:0,files:0})
          const row = stems.get(stem)
          add(row,bytes)
          if (suffix === '.jsonl') row.main = true
        }
      }
      if (detail) add(detail,bytes)
      if (current) {
        add(current.row,bytes)
        current.files?.push({file,bytes,stamp:stamp(stat)})
      }
      if ((profile || current) && stat.mtimeMs >= cutoff) {
        if (profile) profile.active = true
        else current.row.blocked = '最近 30 分钟有写入，暂按占用保护。'
      }
    }
  }
  walk(root,'',groupFor(root,groupsByDir.get('')))
  for (const {row,hash,profile} of caches) {
    if (row === legacyCache?.row) row.blocked = '属于其他应用，无法确认占用情况，仅供查看。'
    else if (row === desktopCache?.row) row.blocked = '桌面端正在运行，已保护。'
    else if (profile?.locked) row.blocked = '检测到浏览器锁标记，仅供查看'
    else if (profile?.blocked) row.blocked = profile.blocked
    else if (profile?.active) row.blocked = '该浏览器最近 30 分钟有写入，暂按占用保护。'
    row.token = hash.update(row.blocked || '').digest('hex')
  }
  return {root,totalBytes,skipped,groups:[...groups.values()].filter(row=>row.files),caches,backups,review,runtime:runtimeTotals(stems)}
}

function scanFiles(root) {
  const report = inventory(root)
  try {
    const {bavail,bsize} = fs.statfsSync(report.root)
    report.freeBytes = bavail*bsize
  } catch (error) {
    if (!error.code) throw error
    report.freeBytes = null
  }
  const bySize = (a,b) => b.bytes-a.bytes || a.label.localeCompare(b.label,'zh-CN')
  report.groups.sort(bySize)
  report.caches = report.caches.map(cache=>cache.row).filter(row=>row.files || row.blocked).sort(bySize)
  report.backups.sort(bySize)
  report.review = report.review.filter(row=>row.bytes >= reviewMinBytes).sort(bySize)
  return report
}

function cleanFiles(root, items) {
  if (!Array.isArray(items) || !items.length) throw Error('请选择要清理的缓存')
  const routes = new Set(), tokens = new Map()
  for (const item of items) {
    const {id,token} = item || {}
    if (typeof id !== 'string' || typeof token !== 'string' || !/^[a-f0-9]{64}$/.test(token) ||
        Object.keys(item).some(key=>key !== 'id' && key !== 'token') || tokens.has(id)) throw Error('缓存选择无效或重复')
    tokens.set(id,token)
    const browser = /^browser-([a-fA-F0-9]{16})$/.exec(id)
    let target
    if (browser) target = `${daemons}/${browser[1]}/${profileName}`
    else for (const [dir,[key]] of fixed) if (id === key) target = dir
    if (!target) throw Error('未知的缓存类型')
    while (target !== '.') {
      routes.add(target)
      target = path.posix.dirname(target)
    }
  }
  // Validate the complete selection before removing the first file. Never remove
  // directories recursively or enumerate new files during deletion.
  const {caches} = inventory(root,routes)
  const selected = caches.filter(({row})=>tokens.has(row.id))
  if (selected.length !== tokens.size || selected.some(({row})=>row.blocked || !row.files || row.token !== tokens.get(row.id))) {
    throw Error('缓存已变化、受保护或无法读取，请重新扫描')
  }
  let removedBytes = 0, removedFiles = 0, skipped = 0
  for (const cache of selected) {
    for (const item of cache.files) {
      try {
        const stat = ordinary(item.file,true)
        if (!stat?.isFile() || stamp(stat) !== item.stamp) {
          skipped++
          continue
        }
        fs.unlinkSync(item.file)
        removedBytes += item.bytes
        removedFiles++
      } catch (error) {
        if (!error.code) throw error
        skipped++
      }
    }
  }
  return {removedBytes,removedFiles,skipped}
}

module.exports = {scanFiles,cleanFiles}
