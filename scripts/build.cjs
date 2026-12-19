'use strict';
// 在构建时内联本地模块，保留原有单文件部署方式及 CommonJS 公共接口。
const fs = require('node:fs');
const path = require('node:path');
const { Script } = require('node:vm');
const read = file => fs.readFileSync(path.join(__dirname, file), 'utf8').replace(/\r\n/g, '\n');
const targets = ['session', 'projects', 'plugins'];

function bundle(key) {
  const blocks = new Map();
  function inline(text) {
    return text.replace(/require\('\.\.\/(core|adapters)\/([a-z]+)\.cjs'\)/g, (_, folder, name) => {
      const id = 'awo_' + folder + '_' + name;
      if (!blocks.has(id)) {
        const body = inline(read(folder + '/' + name + '.cjs'));
        // 不缩进源文件，避免改变跨行模板字符串。
        blocks.set(id, 'const ' + id + ' = (() => {\nconst module = { exports: {} };\n' +
          body + '\nreturn module.exports;\n})();\n');
      }
      return id;
    });
  }
  const entry = inline(read('modules/' + key + '.cjs'));
  const result = entry.replace("'use strict';", () =>
    "'use strict';\n// 自动生成。请修改 scripts 下的源码，再运行 node scripts/build.cjs。\n" +
    [...blocks.values()].join('\n'));
  if (result.includes("require('../")) throw Error('未内联的本地依赖 ' + key);
  new Script(result, { filename: key + '.cjs' });
  return result;
}

function build(check) {
  for (const key of targets) {
    const file = '../templates/sync-' + key + '-template.cjs';
    const next = bundle(key);
    if (check) {
      if (next !== read(file)) throw Error('模板与源码不一致 ' + key);
    } else {
      fs.writeFileSync(path.join(__dirname, file), next);
    }
  }
}

if (require.main === module) build(process.argv.includes('--check'));
module.exports = { build, bundle };

