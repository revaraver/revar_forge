'use strict'
const test = require('node:test')
const assert = require('node:assert/strict')
const { resolve } = require('node:path')
const React = require('react')
const { renderToStaticMarkup } = require('react-dom/server')
const { buildSync } = require('esbuild')
const { countMessageText } = require('../src/messageCount.mjs')

// Exercise the real timeline projection and JSX without launching Electron or writing a build.
const { outputFiles } = buildSync({
  stdin: {
    contents: `export { ChatMessage } from './ChatMessage.jsx'
               export { displayed, project } from './timelineModel.js'`,
    resolveDir: resolve(__dirname, '../src')
  },
  platform: 'node', format: 'cjs', packages: 'external', loader: { '.css': 'empty', '.png': 'dataurl' },
  bundle: true, write: false
})
const ui = {}
new Function('module', 'require', outputFiles[0].text)(ui, require)
const { ChatMessage, displayed, project } = ui.exports
const render = (message, props) => renderToStaticMarkup(React.createElement(ChatMessage, { message, onFork(){}, onInherit(){}, ...props }))
const counts = html => Array.from(html.matchAll(/class="oc-message-count"[^>]*>(\d+) 字/g), match => Number(match[1]))

test('中英文、数字和标点逐字计数，忽略空白与不可见控制字符', () => {
  assert.equal(countMessageText(' 你 好，A9!\t\r\n　'), 6)
  assert.equal(countMessageText(' \u200b\u2060\ufeff\u00a0\u200d\u0000'), 0)
  assert.equal(countMessageText(''), 0)
  assert.equal(countMessageText('中 A1.\n'.repeat(10000)), 40000)
})

test('组合字母、罕见汉字、肤色、ZWJ 家庭、旗帜与键帽按字素计数', () => {
  assert.equal(countMessageText('e\u0301 𠮷'), 2)
  assert.equal(countMessageText('\u{1f44d}\u{1f3fd} \u{1f468}\u200d\u{1f469}\u200d\u{1f467} \u{1f1e8}\u{1f1f3} 1\ufe0f\u20e3'), 4)
})

test('用户正文排除系统提醒和自动追加的附件清单，保留普通路径和字面标点', () => {
  const content = '<system-reminder id="1">隐藏\n信息</system-reminder>**好**\n\n附件路径\nC:\\a b.txt\nD:\\c.png'
  const html = render({ role: 'user', content })
  assert.deepEqual(counts(html), [5])
  assert.match(html, /title="从此处创建分支".*class="oc-message-count" title="[^"]*非空白/)
  assert.equal(countMessageText('附件路径\r\n/tmp/a', true), 0)
  assert.equal(countMessageText('/cmd 附件路径\nC:\\a', true), 4)
  assert.equal(countMessageText('附件路径\n示例', true), 6)
  assert.equal(countMessageText('看 /a.txt', true), 7)
  assert.equal(countMessageText('我写的字\n\n引用的历史会话（按需读取，仅作背景资料）\nsession://abc\n\n附件路径\nC:/a.pdf\n\n@"C:/a.mp3"\n\n仅发送路径\nD:/b.mp4',true),4)
})

test('AI 只统计渲染后的文字、链接标签与代码，不计格式、URL、注释和代码栏', () => {
  const content = '## **答** [链接](https://example.org/) <!-- hidden -->\n\n```js\nx = 1;\n```'
  const html = render({ role: 'assistant', content }, { readonly: true })
  assert.deepEqual(counts(html), [7])
  assert.match(html, /从此消息继续/)
  assert.doesNotMatch(html, /从此处创建分支/)
})

test('多段消息在流式和完成拆分后都只统计一次，排除思考、工具、附件与隐藏块', () => {
  const content = [
    { type: 'thinking', thinking: '内部推理' }, { type: 'text', text: 'ab' },
    { type: 'toolCall', id: 't', name: 'test', arguments: { path: 'example' } },
    { type: 'image', data: 'abcd', mimeType: 'image/png' }, { type: 'attachment', text: '文件内容' },
    { type: 'text', hidden: true, text: '隐藏' }, { type: 'text', display: false, text: '元数据' },
    { type: 'text', text: '结论。' }
  ]
  const message = { role: 'assistant', content, errorMessage: '错误', usage: { totalTokens: 100 } }
  const result = { role: 'toolResult', toolCallId: 't', content: '工具输出' }
  const store = { messages: [message, result], finished: new Map(), steps:new Map(), tools:new Map() }
  for (const live of [true, false]) {
    const { rows, results } = project(store, [], live, new Map())
    const parts = rows.filter(row => !row.header)
    const html = parts.map(row => render(displayed(store.messages[row.index], row.split), { resultMap: results })).join('')
    assert.deepEqual(counts(html), [2,3])
  }
  assert.deepEqual(counts(render(result)), [])
})

test('纯图片为 0 字，纯执行过程、系统消息与代理注入的用户消息不显示字数', () => {
  assert.deepEqual(counts(render({ role: 'user', content: [{ type: 'image', data: 'abcd', mimeType: 'image/png' }] })), [0])
  assert.deepEqual(counts(render({ role: 'assistant', content: [{ type: 'thinking', thinking: '思考' }] })), [])
  assert.deepEqual(counts(render({ role: 'system', content: '提示' })), [])
  assert.deepEqual(counts(render({ role: 'user', attribution: 'agent', content: '注入' })), [])
})
