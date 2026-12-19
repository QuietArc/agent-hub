'use strict';
// 仅安装清单内的文件，不自动接入客户端。
const fs = require('node:fs');
const path = require('node:path');
const root = path.resolve(__dirname, '..');
const args = process.argv.slice(2);
if (args.length > 1 || args.some(a => !a.trim() || a.startsWith('-'))) {
  throw Error('用法 node scripts/setup.cjs [新目录]');
}
const dest = path.resolve(args[0] || path.join(require('node:os').homedir(), 'AgentHub'));
if (dest === root || dest.startsWith(root + path.sep)) throw Error('工作区必须放在仓库外');
require('./check-release.cjs');
const files = require('./release-files.json');
const project = path.join(dest,'Project','_tools');
const plugins = path.join(dest,'Plugin');
const skill = path.join(plugins,'skill','agent-hub');
if (fs.lstatSync(dest,{throwIfNoEntry:false})) throw Error('目标已存在，请指定新目录');
fs.mkdirSync(path.dirname(dest),{recursive:true});
fs.mkdirSync(dest);
function copy(file,target) {
  fs.mkdirSync(path.dirname(target),{recursive:true});
  fs.copyFileSync(path.join(root,file),target,fs.constants.COPYFILE_EXCL);
}
for (const file of files) copy(file,path.join(skill,file));
for (const file of ['awo-config.json','awo.cjs','export-project.cjs','migrate-v2-to-v3.cjs','sync-session-template.cjs','sync-projects-template.cjs','sync-plugins-template.cjs']) {
  const dir = file.startsWith('sync-plugins') ? path.join(plugins,'_tools') : project;
  copy('templates/'+file,path.join(dir,file.replace('-template','')));
}
fs.mkdirSync(path.join(plugins,'plugin'));
fs.mkdirSync(path.join(plugins,'mcp'));
fs.writeFileSync(path.join(plugins,'mcp','servers.json'),'{"mcpServers":{}}\n',{flag:'wx'});
console.log('工作区已创建',dest);
console.log('未修改客户端。请先检查',path.join(project,'awo-config.json'));
