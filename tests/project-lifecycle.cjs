'use strict';
// 客户端、工作区、插件库均指向新建的隔离目录。模拟进程忙和时间推进，不控制真实客户端。
const fs = require('node:fs'), path = require('node:path'), os = require('node:os');
const assert = require('node:assert/strict'), cp = require('node:child_process');
const tmp = fs.mkdtempSync(path.join(process.env.AWO_TEST_TEMP || os.tmpdir(),'hub-life-'));
console.log('独立测试目录',tmp);
const p = (...parts) => path.join(tmp,...parts);
const root=p('Project'), client=p('home/.claude.json'), state=p('home/.codex/.codex-global-state.json');
const registry=p('Project/_tools/project-registry.json'), cfg=p('Project/_tools/awo-config.json');
const agy=p('home/.gemini/config/projects'), one=p('Project/甲'), two=p('Project/乙');
const read=f=>JSON.parse(fs.readFileSync(f,'utf8'));
const mkdir=f=>fs.mkdirSync(f,{recursive:true});
function write(f,v) { mkdir(path.dirname(f)); fs.writeFileSync(f,JSON.stringify(v)); }
for (const k of Object.keys(process.env)) if(k.startsWith('AWO_')) delete process.env[k];
Object.assign(process.env,{AWO_TEST_HOME:p('home'),AWO_PROJECT_ROOT:root,AWO_CONFIG_FILE:cfg,
  AI_AGENT_PLUGIN_ROOT:p('Plugin'),CODEX_HOME:p('home/.codex'),DSH_HOME:p('home/.dsh'),
  AWO_SESSIONS_ROOT:p('sessions'),AWO_AGY_SUMMARY_DB:p('no.db')});
write(cfg,{enabledAgents:['claude','codex','antigravity']});
write(client,{projects:{}});
write(state,{'local-projects':{}});
mkdir(agy);
write(path.join(one,'payload.json'),{test:true});
const file=path.join(__dirname,'../templates/sync-projects-template.cjs');
let busy=false;
const exec=cp.execSync;
cp.execSync=cmd=>{assert(cmd.includes('Get-Process'));return busy?'Codex\n':'';};
const hub=require(file);
cp.execSync=exec;
const run=()=>hub.syncSharedProjects();
const cli=(...args)=>JSON.parse(cp.execFileSync(process.execPath,[file,...args],{
  encoding:'utf8',cwd:tmp,stdio:'pipe',env:{...process.env,AWO_IGNORE_PROCESS_CHECK:'1'}}));
const hasCodex=()=>Object.values(read(state)['local-projects']).some(x=>x.rootPaths.includes(one));
function deleteOne() {
  const c=read(client);
  delete c.projects[one];
  write(client,c);
  run();
  const r=read(registry);
  r.projects['甲'].pending.claude.since-=61000;
  write(registry,r);
  return run();
}
run();
fs.renameSync(client,p('home/old'));
assert.equal(run().archivedProjects.length,0);
write(client,{projects:{[p('outside')]:{}}});
fs.renameSync(agy,p('home/old-entries'));
run();
assert.deepEqual(cli('--status').pending,[]);
assert(read(client).projects[one] && fs.existsSync(one));
assert.equal(run().archivedProjects.length,0);
console.log('通过：唯一项目卸载、清空、仅剩外部记录、反重力项目配置缺失保护');
mkdir(two);
run();
busy=true;
const first=deleteOne();
assert.equal(first.archivedProjects.length,1);
assert.deepEqual(cli('--status').removals,[{name:'甲',agents:['codex']}]);
assert(hasCodex() && !fs.existsSync(one));
const session=require('../templates/sync-session-template.cjs');
const old=session.syncOneSession({cwd:one,session_id:'00000000-0000-4000-8000-000000000002',title:'旧窗口',
  transcript_path:path.join(__dirname,'../fixtures/codex.jsonl')},{skipAutoPrune:true},session.buildRuntimeContext('codex'));
assert.equal(old.reason,'missing-project');
assert(!fs.existsSync(one));
const raw=fs.readFileSync(state);
fs.writeFileSync(state,'{');
assert.equal(run().removals.length,1);
fs.writeFileSync(state,raw);
busy=false;
assert.deepEqual(run().removals,[]);
assert(!hasCodex());
assert(!read(registry).projects['甲']);
assert.equal(run().unregisteredFromPeers.length,0);
console.log('通过：跨轮保留、读取异常、空闲后撤销、幂等重试、旧会话不复建');
const restore=archive=>cli('--restore-project',path.basename(archive.archivedTo),'--apply');
restore(first.archivedProjects[0]);
run();
busy=true;
const second=deleteOne();
restore(second.archivedProjects[0]);
busy=false;
assert.deepEqual(run().removals,[]);
assert(hasCodex() && read(client).projects[one]);
busy=true;
fs.renameSync(one,p('removed'));
assert.equal(run().removals.length,1);
mkdir(one);
busy=false;
assert.equal(run().removals.length,0);
assert(hasCodex() && read(client).projects[one]);
console.log('通过：恢复和同名重建取消旧任务，磁盘直接移除可重试');
fs.renameSync(two,p('other'));
run();
const before=fs.readFileSync(registry);
assert.equal(cli('--archive-project','甲').applied,false);
assert(before.equals(fs.readFileSync(registry)));
for(const invalid of ['..','../甲','_tools','Codex','甲/乙','--apply'])
  assert.throws(()=>cli('--archive-project',invalid,'--apply'));
assert.throws(()=>cli('--archive-project','甲','--apply','--hook'));
assert(fs.existsSync(one));
const link=p('Project/Codex/甲'), real=p('Project/Antigravity/甲'), other=p('Project/Workbuddy AI/甲');
mkdir(real); mkdir(path.dirname(link)); mkdir(path.dirname(other));
if(process.platform==='win32'){
  fs.symlinkSync(one,link,'junction');
  fs.symlinkSync(p('other'),other,'junction');
}
const result=cli('--archive-project','甲','--apply');
assert(result.applied && !hasCodex() && !read(client).projects[one] && !fs.existsSync(one));
assert(fs.lstatSync(real).isDirectory());
if(process.platform==='win32'){
  assert.deepEqual(result.retired.errors,[]);
  assert.equal(result.retired.links.length,1);
  assert(!fs.lstatSync(link,{throwIfNoEntry:false}));
  assert(fs.lstatSync(other).isSymbolicLink());
  fs.symlinkSync(one,link,'junction');
  assert.equal(cli('--retire-links').links.length,1);
  assert(fs.lstatSync(link).isSymbolicLink());
  mkdir(one);
  assert.equal(cli('--retire-links','--apply').links.length,0);
  assert(fs.lstatSync(link).isSymbolicLink());
  fs.renameSync(one,p('replacement'));
  assert.equal(cli('--retire-links','--apply').links.length,1);
  assert.equal(cli('--retire-links','--apply').links.length,0);
  assert(fs.existsSync(result.archived.archivedTo));
}
restore(result.archived);
run();
assert(hasCodex() && fs.existsSync(one));
console.log('通过：最后一个项目明确归档、预览、非法参数、联接归属、真实目录保护与恢复');
