'use strict';
const fs = require('node:fs/promises');
const { nativeImage } = require('electron');
const { media, local } = require('./monitor-library.cjs');

// Only the trusted main frame can request a thumbnail. Windows creates video
// previews using the installed shell codecs, without launching a player.
const cache = new Map();
module.exports = async function({path,mtime}) {
  if (!local(path) || !media.test(path)) throw Error('请选择本地媒体文件');
  const key = path + '\0' + mtime;
  if (cache.has(key)) return cache.get(key);
  const stat = await fs.lstat(path);
  if (!stat.isFile() || stat.mtimeMs !== mtime) return null;
  const image = await nativeImage.createThumbnailFromPath(path,{width:320,height:240});
  if (image.isEmpty()) return null;
  const url = image.toDataURL();
  if (cache.size >= 96) cache.delete(cache.keys().next().value);
  cache.set(key,url);
  return url;
};
