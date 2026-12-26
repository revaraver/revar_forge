'use strict'
// Use the same commit text in the installed app and the separately signed index.
module.exports = message => {
  const text = message.replace(/\r\n?/g, '\n').replace(/[<>`@\u0000-\u0008\u000b-\u001f\u007f\u202a-\u202e\u2066-\u2069]/g, '').trim()
  if (!text) throw Error('请在提交中写明本次预览版的改动')
  // Leave room for UTF-8, JSON escaping and the rest of the 16 KiB manifest.
  const chars = Array.from(text)
  return chars.length <= 3000 ? text : chars.slice(0, 2999).join('') + '…'
}
