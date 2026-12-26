'use strict'
const fs = require('node:fs')
const path = require('node:path')
const {isDeepStrictEqual} = require('node:util')
const {packages} = require('../../package-lock.json')
const app = require('../../package.json')
const engine = require('./lock.json')
const root = path.resolve(__dirname, '../..')
const filename = 'THIRD_PARTY_NOTICES.txt'
const divider = '='.repeat(76)
const noticeFile = /^(?:(?:third[._ -]?party[._ -]?)?(?:licen[cs]es?|notices?|copyrights?|attributions?)|copying|patents|authors)(?:[-_ ][\w.-]+)?(?:\.(?:txt|md|rst|html|mit|bsd))?$/i
const read = file => fs.readFileSync(file, 'utf8')
const stat = file => fs.lstatSync(file, {throwIfNoEntry:false})

function windowsTarget(list, target) {
  return !list || (!list.includes('!' + target) &&
    (list.includes(target) || list.every(item => item.startsWith('!'))))
}

function productionPackages() {
  if (!isDeepStrictEqual(app.dependencies, packages[''].dependencies)) {
    throw Error('生产依赖与 package-lock.json 不一致')
  }
  // npm marks dev-only entries throughout the lock, including nested installs.
  // Installed optional, devOptional and peer packages can be used in production.
  const result = []
  const physicalRoot = fs.realpathSync.native(root)
  for (const [key, entry] of Object.entries(packages)) {
    if (!key || entry.dev || !windowsTarget(entry.os, 'win32') || !windowsTarget(entry.cpu, 'x64')) continue
    const name = entry.name || key.split('node_modules/').at(-1)
    const dir = path.join(root, key)
    const info = stat(dir)
    if ((entry.optional || entry.devOptional) && !info) continue
    if (!key.startsWith('node_modules/') || entry.link || !info?.isDirectory() ||
        path.relative(physicalRoot, fs.realpathSync.native(dir)) !== path.normalize(key)) {
      throw Error(`缺少本地生产依赖或不是普通目录 ${name}`)
    }
    const manifest = path.join(dir, 'package.json')
    if (!stat(manifest)?.isFile()) throw Error(`缺少依赖清单 ${name}`)
    const pkg = JSON.parse(read(manifest))
    if (pkg.name !== name || pkg.version !== entry.version) {
      throw Error(`已安装的 ${name} 与 package-lock.json 版本不一致`)
    }
    result.push({dir, pkg, id:`${name}@${pkg.version}`})
  }
  for (const name of Object.keys(app.dependencies)) {
    if (!result.some(item => item.dir === path.join(root, 'node_modules', name))) {
      throw Error(`缺少直接生产依赖 ${name}`)
    }
  }
  return result.sort((a,b) => a.id < b.id ? -1 : a.id > b.id ? 1 : 0)
}

// Include vendored components such as PDF.js fonts and codecs and node-pty's
// winpty. Nested npm packages have their own lock entries and version headers.
function notices(dir, prefix = '', files = []) {
  for (const entry of fs.readdirSync(dir, {withFileTypes:true})) {
    if (entry.name === 'node_modules' || entry.name === '.git') continue
    const relative = prefix + entry.name
    if (entry.isDirectory()) notices(path.join(dir, entry.name), relative + '/', files)
    else if (entry.isFile() && noticeFile.test(entry.name)) files.push(relative)
  }
  return files
}

function pdfNotice(file) {
  const fd = fs.openSync(file, 'r')
  const header = Buffer.allocUnsafe(2048)
  try {
    const text = header.toString('utf8', 0, fs.readSync(fd, header))
    const match = text.match(/^\/\*\*\s*\* @licstart[\s\S]*?@licend[\s\S]*?\*\//)
    if (!match) throw Error('无法提取 PDF.js 的版权声明')
    return match[0]
  } finally { fs.closeSync(fd) }
}

function packageNotices({dir, pkg, id}, installed) {
  const license = typeof pkg.license === 'string' ? pkg.license : pkg.license?.type
  const parts = [divider, id + (license ? `  (${license})` : '')]
  const files = notices(dir).sort()
  if (!files.some(file => !file.includes('/') && /^(?:licen[cs]e|copying)/i.test(file))) {
    // The native binary is distributed separately without a LICENSE file.
    const owner = installed.find(item => item.pkg.name === '@napi-rs/canvas' && item.pkg.version === pkg.version)
    if (pkg.name !== '@napi-rs/canvas-win32-x64-msvc' || !owner || !pkg.repository?.url ||
        pkg.repository.url !== owner.pkg.repository?.url || license !== owner.pkg.license ||
        owner.pkg.optionalDependencies?.[pkg.name] !== pkg.version) {
      throw Error(`缺少许可证原文 ${id}，请补齐对应版本的上游授权后再发布`)
    }
    parts.push(`\n[Project LICENSE from ${owner.id}]`, read(path.join(owner.dir, 'LICENSE')))
  }
  for (const file of files) {
    const text = read(path.join(dir, file))
    if (!/\S/.test(text) || /[\0\uFFFD]/.test(text)) throw Error(`许可文件为空或编码无效 ${id} ${file}`)
    parts.push(`\n[${file}]`, text)
  }
  if (pkg.name === 'pdfjs-dist') {
    const headers = ['pdf.mjs', 'pdf.worker.mjs'].map(file => pdfNotice(path.join(dir, 'build', file)))
    parts.push('\n[PDF.js JavaScript license notice]', ...new Set(headers))
  }
  if (pkg.name === 'node-pty') {
    const versions = fs.readdirSync(path.join(dir, 'third_party/conpty'), {withFileTypes:true}).filter(e => e.isDirectory())
    if (versions.length !== 1 || versions[0].name !== conptyVersion) {
      throw Error('ConPTY 版本已变更，请更新对应的 Microsoft LICENSE 和 NOTICE.md')
    }
    parts.push('', conptyNotices)
  }
  return parts.join('\n')
}

function runtimeNotices(output) {
  // Keep the original files in their native formats, including Chromium HTML.
  const staged = !!stat(path.join(output, 'revar_forge.exe'))
  const windows = path.join(root, 'win-runtime')
  const runtime = staged ? output : stat(windows) ? windows : path.join(root, 'node_modules/electron/dist')
  const electron = staged ? 'LICENSE.electron' : 'LICENSE'
  const required = [electron, 'LICENSES.chromium.html', 'version']
  if (staged) required.push('runtime/node/LICENSE', 'runtime/omp/LICENSE')
  for (const file of required) {
    const info = stat(path.join(runtime, file))
    if (!info?.isFile() || !info.size) throw Error(`缺少运行时文件 ${file}`)
  }
  const version = read(path.join(runtime, 'version')).trim()
  if (version !== packages['node_modules/electron'].version) throw Error('Electron 运行时版本与锁文件不一致')
  return [
    'Runtime licenses and notices in the Windows distribution',
    `Electron ${version} (MIT)  —  LICENSE.electron`,
    'Chromium and its third-party components  —  LICENSES.chromium.html',
    `Node.js ${engine.nodeVersion} and bundled components  —  runtime/node/LICENSE`,
    `Oh My Pi (OMP) ${engine.version} (MIT, modified for revar_forge)  —  runtime/omp/LICENSE`,
    `https://github.com/can1357/oh-my-pi/tree/${engine.revision}`,
    '', read(path.join(runtime, electron))
  ].join('\n')
}

function engineNotices() {
  const {bunVersion,revision}=require('./primary-lock.json')
  if(bunVersion!=='1.4.5'||revision!=='f8e5b80af1229795be26731e0904864a0090f3de') {
    throw Error('请按当前引擎和 Bun 版本更新上游声明及重新链接说明')
  }
  const texts=['LICENSE.bun','LICENSE.LGPL-2.0','LICENSE.LGPL-2.1','NOTICES.omp-js.txt','NOTICES.omp-native.txt']
  return [divider,`FOMP incorporates OMP ${engine.version} and Bun ${bunVersion}.`,
    'The OMP-only Google AI Ultra OAuth client is excluded from this distribution.',
    'The embedded Gemma tokenizer data are subject to the terms below and the accompanying Notice.',
    'The Forge license applies only to Forge code. The original licenses of the components below apply independently.',
    'Users may modify and relink the LGPL components and reverse engineer for debugging such modifications.',
    '', 'Sources and relinking instructions',
    'Bun https://github.com/oven-sh/bun/tree/a7733435cf40429e3b35c36072769df2052b80f1',
    'JavaScriptCore / WebKit https://github.com/oven-sh/WebKit/tree/d6375c72affe0f70222cdcb45012b10f0bf3a9d5',
    'TinyCC https://github.com/oven-sh/tinycc/tree/05f0fafaa3be31e31d7b4b5c17dc60f62c991171',
    'The TinyCC patch and the WebKit build scripts are in the pinned Bun source.',
    `OMP https://github.com/can1357/oh-my-pi/tree/${revision}`,
    `Forge build instructions, storage patch and packaging filter https://github.com/revaraver/revar_forge/tree/v${app.version}/tools/engine`,
    'Build Bun with the modified libraries using the upstream instructions below.',
    'To use the rebuilt Bun as the executable template, set BUN_COMPILE_EXECUTABLE_PATH to its absolute path',
    'and run the upstream scripts/build-binary.ts in packages/coding-agent with the Forge release-engine.mjs preload',
    'and FORGE_ENGINE_CANDIDATE set to a new absolute output path. See the project README for the pinned inputs.',
    ...texts.map(name=>{const text=read(path.join(__dirname,name))
      if(!/\S/.test(text)||/[\0\uFFFD]/.test(text))throw Error('引擎声明为空或编码无效 '+name)
      return `\n${divider}\n[${name}]\n${text}`
    })].join('\n')
}

function generate(output) {
  if (path.resolve(output).split(path.sep).some(name => name.toLowerCase() === 'node_modules')) {
    throw Error('请将公告输出到依赖目录之外')
  }
  const installed = productionPackages()
  const sections = [
    'revar_forge — Third-party licenses and notices for Windows x64',
    runtimeNotices(output),
    engineNotices(),
    `Installed npm production dependencies including transitive packages (${installed.length})`,
    ...installed.map(item => packageNotices(item, installed))
  ]
  const text = sections.join('\n\n') + '\n'
  if (/\b[A-Za-z]:[\\/](?!\/)|file:\/\/|\/(?:home|Users)\//i.test(text)) {
    throw Error('公告中发现本机路径，请核实来源后再发布')
  }
  const target = path.join(output, filename)
  const existing = stat(target)
  if (existing && (!existing.isFile() || existing.nlink > 1)) throw Error('公告输出目标不是独立普通文件')
  fs.mkdirSync(output, {recursive:true})
  fs.writeFileSync(target, text)
  console.log(`已生成 ${filename}，收录 ${installed.length} 个 npm 生产依赖`)
}

// node-pty ships ConPTY and OpenConsole without these upstream files. The
// matching Microsoft release is pinned here to keep notice generation offline.
const conptyVersion = '1.23.251008001'
const conptyNotices = `Microsoft.Windows.Console.ConPTY ${conptyVersion} (conpty.dll and OpenConsole.exe)
https://github.com/microsoft/terminal/releases/tag/v1.23.12811.0

[Microsoft Terminal LICENSE]
Copyright (c) Microsoft Corporation. All rights reserved.

MIT License

Permission is hereby granted, free of charge, to any person obtaining a copy
of this software and associated documentation files (the "Software"), to deal
in the Software without restriction, including without limitation the rights
to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
copies of the Software, and to permit persons to whom the Software is
furnished to do so, subject to the following conditions:

The above copyright notice and this permission notice shall be included in all
copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED *AS IS*, WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
SOFTWARE.

[Microsoft Terminal project-wide NOTICE.md]
# NOTICES AND INFORMATION
Do Not Translate or Localize

This software incorporates material from third parties. Microsoft makes certain
open source code available at [http://3rdpartysource.microsoft.com](http://3rdpartysource.microsoft.com), or you may
send a check or money order for US $5.00, including the product name, the open
source component name, and version number, to:

\`\`\`
Source Code Compliance Team
Microsoft Corporation
One Microsoft Way
Redmond, WA 98052
USA
\`\`\`

Notwithstanding any other terms, you may reverse engineer this software to the
extent required to debug changes to any libraries licensed under the GNU Lesser
General Public License.

## jsoncpp

**Source**: [https://github.com/open-source-parsers/jsoncpp](https://github.com/open-source-parsers/jsoncpp)

### License

\`\`\`
Copyright (c) 2007-2010 Baptiste Lepilleur and The JsonCpp Authors

Permission is hereby granted, free of charge, to any person
obtaining a copy of this software and associated documentation
files (the "Software"), to deal in the Software without
restriction, including without limitation the rights to use, copy,
modify, merge, publish, distribute, sublicense, and/or sell copies
of the Software, and to permit persons to whom the Software is
furnished to do so, subject to the following conditions:

The above copyright notice and this permission notice shall be
included in all copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND,
EXPRESS OR IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF
MERCHANTABILITY, FITNESS FOR A PARTICULAR PURPOSE AND
NONINFRINGEMENT. IN NO EVENT SHALL THE AUTHORS OR COPYRIGHT HOLDERS
BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER LIABILITY, WHETHER IN AN
ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM, OUT OF OR IN
CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
SOFTWARE.
\`\`\`

## chromium/base/numerics

**Source**: [https://github.com/chromium/chromium/tree/master/base/numerics](https://github.com/chromium/chromium/tree/master/base/numerics)

### License

\`\`\`
Copyright 2015 The Chromium Authors. All rights reserved.

Redistribution and use in source and binary forms, with or without
modification, are permitted provided that the following conditions are
met:

   * Redistributions of source code must retain the above copyright
notice, this list of conditions and the following disclaimer.
   * Redistributions in binary form must reproduce the above
copyright notice, this list of conditions and the following disclaimer
in the documentation and/or other materials provided with the
distribution.
   * Neither the name of Google Inc. nor the names of its
contributors may be used to endorse or promote products derived from
this software without specific prior written permission.

THIS SOFTWARE IS PROVIDED BY THE COPYRIGHT HOLDERS AND CONTRIBUTORS
"AS IS" AND ANY EXPRESS OR IMPLIED WARRANTIES, INCLUDING, BUT NOT
LIMITED TO, THE IMPLIED WARRANTIES OF MERCHANTABILITY AND FITNESS FOR
A PARTICULAR PURPOSE ARE DISCLAIMED. IN NO EVENT SHALL THE COPYRIGHT
OWNER OR CONTRIBUTORS BE LIABLE FOR ANY DIRECT, INDIRECT, INCIDENTAL,
SPECIAL, EXEMPLARY, OR CONSEQUENTIAL DAMAGES (INCLUDING, BUT NOT
LIMITED TO, PROCUREMENT OF SUBSTITUTE GOODS OR SERVICES; LOSS OF USE,
DATA, OR PROFITS; OR BUSINESS INTERRUPTION) HOWEVER CAUSED AND ON ANY
THEORY OF LIABILITY, WHETHER IN CONTRACT, STRICT LIABILITY, OR TORT
(INCLUDING NEGLIGENCE OR OTHERWISE) ARISING IN ANY WAY OUT OF THE USE
OF THIS SOFTWARE, EVEN IF ADVISED OF THE POSSIBILITY OF SUCH DAMAGE.
\`\`\`

## \\{fmt\\}

**Source**: [https://github.com/fmtlib/fmt](https://github.com/fmtlib/fmt)

### License

\`\`\`
MIT License

Copyright (c) 2012 - present, Victor Zverovich

Permission is hereby granted, free of charge, to any person obtaining
a copy of this software and associated documentation files (the
"Software"), to deal in the Software without restriction, including
without limitation the rights to use, copy, modify, merge, publish,
distribute, sublicense, and/or sell copies of the Software, and to
permit persons to whom the Software is furnished to do so, subject to
the following conditions:

The above copyright notice and this permission notice shall be
included in all copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND,
EXPRESS OR IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF
MERCHANTABILITY, FITNESS FOR A PARTICULAR PURPOSE AND
NONINFRINGEMENT. IN NO EVENT SHALL THE AUTHORS OR COPYRIGHT HOLDERS BE
LIABLE FOR ANY CLAIM, DAMAGES OR OTHER LIABILITY, WHETHER IN AN ACTION
OF CONTRACT, TORT OR OTHERWISE, ARISING FROM, OUT OF OR IN CONNECTION
WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE SOFTWARE.

--- Optional exception to the license ---

As an exception, if, as a result of your compiling your source code, portions
of this Software are embedded into a machine-executable object form of such
source code, you may redistribute such embedded portions in such object form
without including the above copyright and permission notices.
\`\`\`

## interval_tree

**Source**: [https://github.com/ekg/IntervalTree](https://github.com/ekg/IntervalTree)

### License

\`\`\`
Copyright (c) 2011 Erik Garrison

Permission is hereby granted, free of charge, to any person obtaining a copy of
this software and associated documentation files (the "Software"), to deal in
the Software without restriction, including without limitation the rights to
use, copy, modify, merge, publish, distribute, sublicense, and/or sell copies
of the Software, and to permit persons to whom the Software is furnished to do
so, subject to the following conditions:

The above copyright notice and this permission notice shall be included in all
copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
SOFTWARE.
\`\`\`

## PCG Random Number Generation

**Source**: [https://github.com/imneme/pcg-cpp](https://github.com/imneme/pcg-cpp)

### License

\`\`\`
Copyright (c) 2014-2017 Melissa O'Neill and PCG Project contributors

Permission is hereby granted, free of charge, to any person obtaining a copy
of this software and associated documentation files (the "Software"), to deal
in the Software without restriction, including without limitation the rights
to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
copies of the Software, and to permit persons to whom the Software is
furnished to do so, subject to the following conditions:

The above copyright notice and this permission notice shall be included in all
copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
SOFTWARE.
\`\`\`

## wyhash

**Source**: [https://github.com/wangyi-fudan/wyhash](https://github.com/wangyi-fudan/wyhash)

### License

\`\`\`
This is free and unencumbered software released into the public domain.

Anyone is free to copy, modify, publish, use, compile, sell, or
distribute this software, either in source code form or as a compiled
binary, for any purpose, commercial or non-commercial, and by any
means.

In jurisdictions that recognize copyright laws, the author or authors
of this software dedicate any and all copyright interest in the
software to the public domain. We make this dedication for the benefit
of the public at large and to the detriment of our heirs and
successors. We intend this dedication to be an overt act of
relinquishment in perpetuity of all present and future rights to this
software under copyright law.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND,
EXPRESS OR IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF
MERCHANTABILITY, FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT.
IN NO EVENT SHALL THE AUTHORS BE LIABLE FOR ANY CLAIM, DAMAGES OR
OTHER LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE,
ARISING FROM, OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR
OTHER DEALINGS IN THE SOFTWARE.

For more information, please refer to <http://unlicense.org/>
\`\`\`

## stb

**Source**: [https://github.com/nothings/stb](https://github.com/nothings/stb)

### License

\`\`\`
This is free and unencumbered software released into the public domain.
Anyone is free to copy, modify, publish, use, compile, sell, or distribute this
software, either in source code form or as a compiled binary, for any purpose,
commercial or non-commercial, and by any means.
In jurisdictions that recognize copyright laws, the author or authors of this
software dedicate any and all copyright interest in the software to the public
domain. We make this dedication for the benefit of the public at large and to
the detriment of our heirs and successors. We intend this dedication to be an
overt act of relinquishment in perpetuity of all present and future rights to
this software under copyright law.
THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
AUTHORS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER LIABILITY, WHETHER IN AN
ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM, OUT OF OR IN CONNECTION
WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE SOFTWARE.
\`\`\`

## Oklab
**Source**: [https://bottosson.github.io/posts/oklab/](https://bottosson.github.io/posts/oklab/)

### License

\`\`\`
Copyright (c) 2020 Björn Ottosson
Permission is hereby granted, free of charge, to any person obtaining a copy of
this software and associated documentation files (the "Software"), to deal in
the Software without restriction, including without limitation the rights to
use, copy, modify, merge, publish, distribute, sublicense, and/or sell copies
of the Software, and to permit persons to whom the Software is furnished to do
so, subject to the following conditions:
The above copyright notice and this permission notice shall be included in all
copies or substantial portions of the Software.
THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
SOFTWARE.
\`\`\`

## ColorBrewer
**Source**: [https://colorbrewer2.org/](https://colorbrewer2.org/)

### License

\`\`\`
Apache-Style Software License for ColorBrewer software and ColorBrewer Color Schemes

Copyright (c) 2002 Cynthia Brewer, Mark Harrower, and The Pennsylvania State University.

Licensed under the Apache License, Version 2.0 (the "License"); you may not use this file except in compliance with the License.
You may obtain a copy of the License at

http://www.apache.org/licenses/LICENSE-2.0

Unless required by applicable law or agreed to in writing, software distributed
under the License is distributed on an "AS IS" BASIS, WITHOUT WARRANTIES OR
CONDITIONS OF ANY KIND, either express or implied. See the License for the
specific language governing permissions and limitations under the License.
\`\`\`

## cmark
**Source**: [https://github.com/commonmark/cmark](https://github.com/commonmark/cmark)

### License
Copyright (c) 2014, John MacFarlane

All rights reserved.

Redistribution and use in source and binary forms, with or without
modification, are permitted provided that the following conditions are met:

    * Redistributions of source code must retain the above copyright
      notice, this list of conditions and the following disclaimer.

    * Redistributions in binary form must reproduce the above
      copyright notice, this list of conditions and the following
      disclaimer in the documentation and/or other materials provided
      with the distribution.

THIS SOFTWARE IS PROVIDED BY THE COPYRIGHT HOLDERS AND CONTRIBUTORS
"AS IS" AND ANY EXPRESS OR IMPLIED WARRANTIES, INCLUDING, BUT NOT
LIMITED TO, THE IMPLIED WARRANTIES OF MERCHANTABILITY AND FITNESS FOR
A PARTICULAR PURPOSE ARE DISCLAIMED. IN NO EVENT SHALL THE COPYRIGHT
OWNER OR CONTRIBUTORS BE LIABLE FOR ANY DIRECT, INDIRECT, INCIDENTAL,
SPECIAL, EXEMPLARY, OR CONSEQUENTIAL DAMAGES (INCLUDING, BUT NOT
LIMITED TO, PROCUREMENT OF SUBSTITUTE GOODS OR SERVICES; LOSS OF USE,
DATA, OR PROFITS; OR BUSINESS INTERRUPTION) HOWEVER CAUSED AND ON ANY
THEORY OF LIABILITY, WHETHER IN CONTRACT, STRICT LIABILITY, OR TORT
(INCLUDING NEGLIGENCE OR OTHERWISE) ARISING IN ANY WAY OUT OF THE USE
OF THIS SOFTWARE, EVEN IF ADVISED OF THE POSSIBILITY OF SUCH DAMAGE.

-----

houdini.h, houdini_href_e.c, houdini_html_e.c, houdini_html_u.c

derive from https://github.com/vmg/houdini (with some modifications)

Copyright (C) 2012 Vicent Martí

Permission is hereby granted, free of charge, to any person obtaining a copy of
this software and associated documentation files (the "Software"), to deal in
the Software without restriction, including without limitation the rights to
use, copy, modify, merge, publish, distribute, sublicense, and/or sell copies
of the Software, and to permit persons to whom the Software is furnished to do
so, subject to the following conditions:

The above copyright notice and this permission notice shall be included in all
copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
SOFTWARE.

-----

buffer.h, buffer.c, chunk.h

are derived from code (C) 2012 Github, Inc.

Permission is hereby granted, free of charge, to any person obtaining a copy of
this software and associated documentation files (the "Software"), to deal in
the Software without restriction, including without limitation the rights to
use, copy, modify, merge, publish, distribute, sublicense, and/or sell copies
of the Software, and to permit persons to whom the Software is furnished to do
so, subject to the following conditions:

The above copyright notice and this permission notice shall be included in all
copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
SOFTWARE.

-----

utf8.c and utf8.c

are derived from utf8proc
(<http://www.public-software-group.org/utf8proc>),
(C) 2009 Public Software Group e. V., Berlin, Germany.

Permission is hereby granted, free of charge, to any person obtaining a
copy of this software and associated documentation files (the "Software"),
to deal in the Software without restriction, including without limitation
the rights to use, copy, modify, merge, publish, distribute, sublicense,
and/or sell copies of the Software, and to permit persons to whom the
Software is furnished to do so, subject to the following conditions:

The above copyright notice and this permission notice shall be included in
all copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING
FROM, OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER
DEALINGS IN THE SOFTWARE.

-----

The normalization code in normalize.py was derived from the
markdowntest project, Copyright 2013 Karl Dubost:

The MIT License (MIT)

Copyright (c) 2013 Karl Dubost

Permission is hereby granted, free of charge, to any person obtaining
a copy of this software and associated documentation files (the
"Software"), to deal in the Software without restriction, including
without limitation the rights to use, copy, modify, merge, publish,
distribute, sublicense, and/or sell copies of the Software, and to
permit persons to whom the Software is furnished to do so, subject to
the following conditions:

The above copyright notice and this permission notice shall be
included in all copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND,
EXPRESS OR IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF
MERCHANTABILITY, FITNESS FOR A PARTICULAR PURPOSE AND
NONINFRINGEMENT. IN NO EVENT SHALL THE AUTHORS OR COPYRIGHT HOLDERS BE
LIABLE FOR ANY CLAIM, DAMAGES OR OTHER LIABILITY, WHETHER IN AN ACTION
OF CONTRACT, TORT OR OTHERWISE, ARISING FROM, OUT OF OR IN CONNECTION
WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE SOFTWARE.

-----

The CommonMark spec (test/spec.txt) is

Copyright (C) 2014-15 John MacFarlane

Released under the Creative Commons CC-BY-SA 4.0 license:
<http://creativecommons.org/licenses/by-sa/4.0/>.

-----

The test software in test/ is

Copyright (c) 2014, John MacFarlane

All rights reserved.

Redistribution and use in source and binary forms, with or without
modification, are permitted provided that the following conditions are met:

    * Redistributions of source code must retain the above copyright
      notice, this list of conditions and the following disclaimer.

    * Redistributions in binary form must reproduce the above
      copyright notice, this list of conditions and the following
      disclaimer in the documentation and/or other materials provided
      with the distribution.

THIS SOFTWARE IS PROVIDED BY THE COPYRIGHT HOLDERS AND CONTRIBUTORS
"AS IS" AND ANY EXPRESS OR IMPLIED WARRANTIES, INCLUDING, BUT NOT
LIMITED TO, THE IMPLIED WARRANTIES OF MERCHANTABILITY AND FITNESS FOR
A PARTICULAR PURPOSE ARE DISCLAIMED. IN NO EVENT SHALL THE COPYRIGHT
OWNER OR CONTRIBUTORS BE LIABLE FOR ANY DIRECT, INDIRECT, INCIDENTAL,
SPECIAL, EXEMPLARY, OR CONSEQUENTIAL DAMAGES (INCLUDING, BUT NOT
LIMITED TO, PROCUREMENT OF SUBSTITUTE GOODS OR SERVICES; LOSS OF USE,
DATA, OR PROFITS; OR BUSINESS INTERRUPTION) HOWEVER CAUSED AND ON ANY
THEORY OF LIABILITY, WHETHER IN CONTRACT, STRICT LIABILITY, OR TORT
(INCLUDING NEGLIGENCE OR OTHERWISE) ARISING IN ANY WAY OUT OF THE USE
OF THIS SOFTWARE, EVEN IF ADVISED OF THE POSSIBILITY OF SUCH DAMAGE.

# Microsoft Open Source

This product also incorporates source code from other Microsoft open source projects, all licensed under the MIT license.

## \`GSL\`

**Source**: [https://github.com/microsoft/GSL](https://github.com/microsoft/GSL)

## \`Microsoft-UI-XAML\`

**Source**: [https://github.com/microsoft/Microsoft-UI-XAML](https://github.com/microsoft/Microsoft-UI-XAML)

## \`VirtualDesktopUtils\`

**Source**: [https://github.com/microsoft/PowerToys](https://github.com/microsoft/PowerToys)

## \`wil\`

**Source**: [https://github.com/microsoft/wil](https://github.com/microsoft/wil)

### License

\`\`\`
The MIT License

Copyright (c) Microsoft Corporation. All rights reserved.

Permission is hereby granted, free of charge, to any person obtaining a copy
of this software and associated documentation files (the "Software"), to deal
in the Software without restriction, including without limitation the rights
to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
copies of the Software, and to permit persons to whom the Software is
furnished to do so, subject to the following conditions:

The above copyright notice and this permission notice shall be included in
all copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN
THE SOFTWARE.
\`\`\`
`

module.exports = {generate}
if (require.main === module) {
  try {
    if (process.argv.length !== 3 || !process.argv[2]) throw Error('用法：node tools/engine/third-party.cjs <输出目录>')
    generate(path.resolve(process.argv[2]))
  } catch (error) {
    console.error(error.code || error.message)
    process.exitCode = 1
  }
}
