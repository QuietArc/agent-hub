'use strict';
// 扫描工作树，报错只显示位置和类别。Git 历史需单独审查。
const fs = require('node:fs');
const path = require('node:path');
const base = path.resolve(__dirname,'..');
const list = require('./release-files.json');
const expected = new Set(list);
const rules = [
  ['用户路径', /(?:[a-z]:[\\/]+users|\/(?:home|Users))[\\/]+(?!Example[\\/])[\w.-]+/i],
  ['邮箱', /[\w.+-]+@[\w.-]+\.[a-z]{2,}/i],
  ['手机号', /\b1[3-9]\d{9}\b/],
  ['内网 IP', /\b(?:10|192\.168|172\.(?:1[6-9]|2\d|3[01]))(?:\.\d{1,3}){2,3}\b/],
  ['凭据', /(?:sk-|gh[pousr]_|github_pat_|AKIA|AIza|xox[baprs]-)[\w-]{15,}|-----BEGIN (?:[A-Z]+ )?PRIVATE KEY-----|Bearer\s+[\w.~+/-]{24,}/i],
  ['会话标识', /\b(?!00000000-0000-4000-8000-00000000000[23]\b)[\da-f]{8}-(?:[\da-f]{4}-){3}[\da-f]{12}\b/i]
];
function check(dir) {
  for(const entry of fs.readdirSync(path.join(base,dir),{withFileTypes:true})) {
    const file = dir+entry.name;
    if(file==='.git') continue;
    if(entry.isSymbolicLink()) throw Error('禁止联接 '+file);
    if(entry.isDirectory() && list.some(n=>n.startsWith(file+'/'))) {check(file+'/');continue;}
    if(!entry.isFile() || !expected.delete(file)) throw Error('清单外文件 '+file);
    const body=fs.readFileSync(path.join(base,file),'utf8');
    if(body.includes('\0')) throw Error('异常二进制文件 '+file);
    body.split(/\r?\n/).forEach((line,i)=>{
      for (const [name,re] of rules) if(re.test(line)) throw Error(name+' '+file+' '+(i+1));
    });
    if(file.endsWith('.json')) JSON.parse(body);
    if(file.endsWith('.jsonl')) body.trim().split(/\r?\n/).forEach(line=>JSON.parse(line));
    if(file.endsWith('.cjs')) new (require('node:vm').Script)(body,{filename:file});
  }
}
check('');
if(expected.size || new Set(list).size!==list.length) throw Error('清单不一致 '+[...expected].join(','));
require('./build.cjs').build(true);
console.log('发布清单、常见隐私特征、语法及模板检查通过，共 '+list.length+' 个文件');
