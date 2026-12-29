'use strict'
const test = require('node:test')
const assert = require('node:assert/strict')
const { audioHeader, audioPaths, mediaKind, pastedMediaPaths, fileMention, queuedDraft, pathOnlyHeader, imagePathText } = require('../src/attachmentPaths.mjs')
const { countMessageText } = require('../src/messageCount.mjs')

const cwd = 'D:\\项目\\src'

test('视频引用与图片和仅路径附件共存，撤回还原各自模式，旧视频不重复显示路径', () => {
  const path = cwd + '\\测试 1.mp4', photo = cwd + '\\原图.png'
  const only = `仅发送路径\n${cwd}\\其他.mov`
  const text = `参考动作\n\n${fileMention(photo)}\n\n视频引用\n${path}\n\n${only}`
  assert.equal(imagePathText(text, [{path}, {path:photo}]), `参考动作\n\n${only}`)
  assert.equal(imagePathText(`参考动作\n\n${fileMention(path)}`, [{path}]), '参考动作')
  const draft = queuedDraft([text])
  assert.equal(draft.text,'参考动作')
  assert.deepEqual(draft.files.map(f=>[f.kind,f.pathOnly]), [['video',true],['video',false],['image',false]])
  assert.equal(draft.files[1].path,path)
})

test('音频引用与图像、视频和仅路径项混排，撤回保留模式，正文不统计附件', () => {
  const photo = cwd + '\\图.png', video = cwd + '\\片段.mp4', audio = cwd + '\\录音 (1).WAV'
  const section = `${audioHeader}\n${audio}\n/tmp/2.mp3`, only = `${pathOnlyHeader}\n/tmp/3.wav`
  const text = `听听\n\n${fileMention(photo)}\n\n${section}\n\n视频引用\n${video}\n\n${only}`
  assert.deepEqual(audioPaths(text), [audio, '/tmp/2.mp3'])
  assert.deepEqual(audioPaths(`${section}\n\n普通正文`), [])
  assert.deepEqual(audioPaths(`${section}\nrelative.flac`), [])
  assert.deepEqual(audioPaths(only), [])
  assert.equal(imagePathText(text, [{path:photo}, {path:video}]), `听听\n\n${section}\n\n${only}`)
  const draft = queuedDraft([text])
  assert.equal(draft.text, '听听')
  assert.deepEqual(draft.files.map(f => [f.path, f.pathOnly]), [
    ['/tmp/3.wav', true], [video, false], [audio, false], ['/tmp/2.mp3', false], [photo, false],
  ])
  assert.equal(countMessageText(`听听\n\n${section}`, true), 2)
})

test('关联图片只在画廊显示，保留正文、未读到的文件及手动路径', () => {
  const path = cwd + '\\聊天图片.png', image = fileMention(path), pictures = [{path}]
  const other = fileMention('D:/missing.png'), caption = `请核对 ${image} 的文字`
  const only = `${pathOnlyHeader}\n${path}`
  assert.equal(imagePathText(image, pictures), '')
  assert.equal(imagePathText(`${caption}\n\n${image}`, pictures), caption)
  assert.equal(imagePathText(`${caption}\n\n${image}\n${other}\n\n${only}`, pictures), `${caption}\n\n${other}\n\n${only}`)
  assert.equal(imagePathText(`${image}\n\n${only}`, pictures), only)
  assert.equal(imagePathText(`${image}\n\n正文`, pictures), `${image}\n\n正文`)
  assert.equal(imagePathText(caption, pictures), caption)
  assert.equal(imagePathText(other, pictures), other)
  assert.equal(imagePathText(image, []), image)
})

test('媒体类型按最后的扩展名判断，忽略大小写', () => {
  for (const [kind, list] of Object.entries({image:'png jpg jpeg gif webp',video:'mp4 mov mkv webm avi m4v wmv',audio:'mp3 wav m4a ogg opus flac aac aiff aif wma'})) {
    for (const ext of list.split(' ')) assert.equal(mediaKind(`demo.${ext}`), kind)
  }
  assert.equal(mediaKind('C:\\照片.JPEG'), 'image')
  assert.equal(mediaKind('素材/片段.M4V'), 'video')
  assert.equal(mediaKind('录音.AIFF'), 'audio')
  assert.equal(mediaKind('photo.jpg.exe'), null)
})

test('队列撤回保留媒体、仅路径和剪贴板图片，不改正文中的引用', () => {
  const image = { type:'image', data:'fixture' }
  const body = '请检查 @"D:/demo.mp4" 和 @"说明.txt"'
  const restored = queuedDraft([{text:`${body}\n\n@"D:/声音.wav"\n@"C:/短 片.mp4"\n\n${pathOnlyHeader}\nD:/照片.png`, images:[image]}, '下一条'])
  assert.equal(restored.text, body + '\n\n下一条')
  assert.deepEqual(restored.files.map(f => f.name), ['图片','照片.png','声音.wav','短 片.mp4'])
  assert.equal(restored.files[0].image, image)
  assert.equal(restored.files[1].pathOnly, true)
  assert.equal(restored.files[3].pathOnly, false)
  assert.equal(queuedDraft(['@"文档.txt"']).text, '@"文档.txt"')
})
test('资源管理器多选、路径中的空格和括号以及 OMP 引用', () => {
  const text = `"C:\\相册\\旅行 (1).png" 'D:/音乐/第一 首.flac'\r\nE:/video clips/镜头 (2).mov F:\\声音.wav`
  const paths = pastedMediaPaths(text, cwd)
  assert.deepEqual(paths, ['C:\\相册\\旅行 (1).png', 'D:\\音乐\\第一 首.flac', 'E:\\video clips\\镜头 (2).mov', 'F:\\声音.wav'])
  assert.equal(fileMention(paths[0]), '@"C:\\相册\\旅行 (1).png"')
})

test('本地 URL 解码一次，相对路径按工作目录解析', () => {
  assert.deepEqual(pastedMediaPaths('file:///C:/%E5%9B%BE%20%231.webp\n../demo.mp4 "声音 1.ogg" a.gif b.opus', cwd),
    ['C:\\图 #1.webp', 'D:\\项目\\demo.mp4', cwd + '\\声音 1.ogg', cwd + '\\a.gif', cwd + '\\b.opus'])
  assert.deepEqual(pastedMediaPaths('./音频/1.aif', '/tmp/work'), ['/tmp/work/音频/1.aif'])
  assert.deepEqual(pastedMediaPaths('demo.mp4'), [])
})

test('网络、句子、破损引用或混合内容均保留原剪贴板文本', () => {
  for (const text of ['https://site/a.jpg', 'file://server/share/a.jpg', '//server/a.mp3', '\\\\server\\a.png',
    'file:///C:/%ZZ.jpg', '请查看 C:/a.png', '请看 这张图.png', 'a.jpg and b.jpg', '"C:/a.jpg',
    'C:/a.png\n笔记.txt', 'D:/notes.txt E:/a.jpg', 'a.mp4 https://site/b.png', 'D:/a.jpg 说明']) {
    assert.deepEqual(pastedMediaPaths(text, cwd), [], text)
  }
})
