'use strict';
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');

function contained(root, value) {
  const dest = path.resolve(root, value);
  const rel = path.relative(root, dest);
  if (rel === '..' || rel.startsWith('..' + path.sep) || path.isAbsolute(rel)) throw Error('资源路径超出了所属目录');
  return dest;
}

async function exists(dest) {
  try { return await fs.stat(dest); }
  catch (error) {
    if (error.code !== 'ENOENT' && error.code !== 'ENOTDIR') throw error;
  }
}

function validatePath(target) {
  if (typeof target !== 'string' || /[\x00-\x1f<>"|]/.test(target) || /:/.test(target.replace(/^[a-z]:[\\/]/i, ''))) throw Error('无法识别该文件路径');
  if (/^[\\/]{2}/.test(target)) throw Error('请选择本机文件，无法直接打开网络路径');
}

async function destination({cwd, path: target, resource, file, id}) {
  validatePath(target);
  const base = cwd || os.homedir();
  if (resource === 'local') {
    // OMP places local:// next to the session journal, shortening long Windows paths.
    let root = file?.endsWith('.jsonl') && path.resolve(file.slice(0, -6), 'local');
    if (!root || (process.platform === 'win32' && root.length >= 180)) {
      if (!id || /^\.{1,2}$/.test(id)) throw Error('当前会话没有可用的 OMP 产物目录');
      root = path.join(os.tmpdir(), 'omp-local', id.replace(/[^\w.-]/g, '_'));
    }
    return contained(root, target);
  }
  if (resource === 'skill') {
    const {agent} = require('./engine.cjs').paths();
    const [name, ...rest] = target.split(/[\\/]/);
    const relative = name && !rest.length ? path.join(name, 'SKILL.md') : target;
    const standalone = !!process.env.FORGE_PRIVATE_ROOT
    const folders = []
    if (!standalone || path.relative(base,os.homedir())) {
      folders.push(path.join(base,'.omp','skills'), path.join(base,'.agents','skills'))
      if (standalone) folders.push(path.join(base,'.agent','skills'))
    }
    folders.push(path.join(agent,'skills'))
    if (!standalone) folders.push(path.join(os.homedir(),'.agents','skills'))
    for (const folder of folders) {
      const dest = contained(folder, relative);
      if (await exists(dest)) return dest;
    }
    throw Error('未在项目和用户技能目录找到此技能，请在 OMP 中查看');
  }
  if (!target || resource) throw Error('请选择本地文件或目录');
  const expanded = target.replace(/^~(?=[\\/]|$)/, () => os.homedir());
  const dest = path.resolve(base, expanded);
  // References may include the project name even when the session is already inside it.
  const [first, ...rest] = expanded.split(/[\\/]/);
  if (first && first.toLowerCase() === path.basename(base).toLowerCase() && rest.some(Boolean) && !(await exists(path.join(base, first)))) return path.resolve(base, ...rest);
  return dest;
}

async function matches(pattern) {
  const root = path.parse(pattern).root;
  const parts = pattern.slice(root.length).split(path.sep);
  const first = parts.findIndex(part => /[*?\[{]/.test(part));
  if (first < 0) throw Error('请输入需要匹配的文件名');
  const cwd = path.join(root, ...parts.slice(0, first));
  const files = [];
  for await (const entry of fs.glob(parts.slice(first).join('/'), { cwd, withFileTypes: true })) {
    if (files.length === 200) return { files, truncated: true };
    if (entry.isDirectory() || entry.isFile() || entry.isSymbolicLink()) {
      const dest = path.join(entry.parentPath, entry.name);
      files.push({ path: dest, name: path.relative(cwd, dest), dir: entry.isDirectory() });
    }
  }
  return { files, truncated: false };
}

module.exports = async function reference(params, fileAction) {
  const { action, path: name } = params;
  try {
    const dest = await destination(params);
    if (action === 'matches') return await matches(dest);
    const info = await exists(dest);
    if (!info && !['menu', 'copy'].includes(action)) throw Error(`找不到文件或目录「${name}」`);
    const result = await fileAction({ action, cwd: params.cwd, path: dest });
    if (result === 'preview') {
      const stat = info || await exists(dest);
      if (!stat) throw Error(`找不到文件或目录「${name}」`);
      if (stat.isDirectory()) return fileAction({ action: 'open', cwd: params.cwd, path: dest });
      return { action: 'preview', path: dest };
    }
    return result;
  } catch (error) {
    if (['EACCES','EPERM'].includes(error.code)) throw Error(`没有访问「${name}」的权限`);
    if (['ENOENT','ENOTDIR'].includes(error.code)) throw Error(`找不到文件或目录「${name}」`);
    if (['EINVAL', 'ENAMETOOLONG'].includes(error.code)) throw Error('路径格式有误或路径过长');
    throw error;
  }
};

function probeable(value) {
  validatePath(value);
  return !!value && !/[*?\[{]/.test(value) &&
    !/^[\\/](?:device|globalroot|dosdevices)(?:[\\/]|$)/i.test(value) &&
    !/(?:^|[\\/])(?:con|prn|aux|nul|conin\$|conout\$|(?:com|lpt)[0-9¹²³]) *(?:\.|[\\/]|$)/i.test(value);
}

module.exports.probe = async function probe(params) {
  if (!Array.isArray(params?.paths)) return [];
  const {paths,cwd} = params;
  const result = new Array(Math.min(paths.length,64)).fill(false);
  let next = 0;
  async function run() {
    while (next < result.length) {
      const index = next++;
      try {
        const target = paths[index];
        if (!probeable(target)) continue;
        const dest = await destination({cwd,path:target});
        if (!probeable(dest)) continue;
        if (params.resolveOnly === true) {
          result[index] = dest;
          continue;
        }
        const info = await fs.stat(dest);
        if (info.isFile() || info.isDirectory()) result[index] = params.fullPaths === true ? dest : true;
      } catch { /* A bad or inaccessible candidate must not fail its batch. */ }
    }
  }
  // destination may stat a project-name prefix before it returns a path.
  try { if (!probeable(cwd || os.homedir())) return result; }
  catch { return result; }
  await Promise.all(Array.from({length:Math.min(8,result.length)},run));
  return result;
};
