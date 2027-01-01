'use strict';
// 仅使用独立模拟根目录，不读写真客户端。
const fs = require('node:fs'), path = require('node:path'), os = require('node:os');
const assert = require('node:assert/strict'), cp = require('node:child_process');
const base = path.resolve(__dirname,'..');
const tmp = fs.mkdtempSync(path.join(process.env.AWO_TEST_TEMP || os.tmpdir(),'awo34-'));
const f = name => path.join(tmp,name);
const write = (name,v) => {
  fs.mkdirSync(path.dirname(f(name)),{recursive:true});
  fs.writeFileSync(f(name),typeof v==='string'?v:JSON.stringify(v));
};
const read = name => fs.readFileSync(f(name),'utf8');
const json = name => JSON.parse(read(name));
const exists = name => fs.existsSync(f(name));
for (const k of Object.keys(process.env)) if (k.startsWith('AWO_')) delete process.env[k];
Object.assign(process.env,{AWO_PROJECT_ROOT:f('P'),AWO_TEST_HOME:f('H'),AI_AGENT_PLUGIN_ROOT:f('B'),
  CODEX_HOME:f('H/.codex'),DSH_HOME:f('H/.dsh'),AWO_IGNORE_PROCESS_CHECK:'1'});
const cfg = require('../templates/awo-config.json');
cfg.enabledAgents=['claude'];
cfg.projectRoot=f('P');
write('P/_tools/awo-config.json',cfg);
for (const key of ['projects','session','plugins']) {
  const d = key === 'plugins'?'B':'P';
  write(d+'/_tools/sync-'+key+'.cjs',fs.readFileSync(path.join(base,'templates','sync-'+key+'-template.cjs'),'utf8'));
}
for (const tool of ['migrate-v2-to-v3','awo']) write('P/_tools/'+tool+'.cjs',fs.readFileSync(path.join(base,'templates',tool+'.cjs'),'utf8'));
fs.cpSync(path.join(base,'fixtures'),f('P/fixtures'),{recursive:true});
function run(name,args,code=0) {
  const proc=cp.spawnSync(process.execPath,[f(name),...args],{cwd:tmp,encoding:'utf8',windowsHide:true});
  assert.equal(proc.status,code,proc.stderr || proc.stdout.slice(0,350));
  return JSON.parse(proc.stdout);
}
const ss = require(f('P/_tools/sync-session.cjs'));
const ctx = ss.buildRuntimeContext('antigravity');
const api = (...args)=>run('P/_tools/sync-session.cjs',['--agent','antigravity',...args]);

const hub='B/_tools/sync-plugins.cjs',cli=(...args)=>run('P/_tools/awo.cjs',args);
const sync=(...args)=>run(hub,args);
const user='H/.claude.json',link='H/.claude/skills/alpha';
write('B/mcp/servers.json',{mcpServers:{demo:{command:'one'}}});
write('B/skill/alpha/SKILL.md','alpha');
write(user,{projects:{}});
write('H/.claude/notes','x');
const a=sync('--target','claude').claude;
assert(a.batch&&exists(link));
assert.equal(sync('--target','claude').claude.batch,null);
assert(!sync('--rollback',a.batch).applied);
assert(sync('--rollback',a.batch,'--apply').applied);
assert(!exists(link));
assert.deepEqual(json(user),{projects:{}});
const b=sync('--target','claude').claude;
write(user,{projects:{},mcpServers:{demo:{command:'private-value'}}});
write('B/skill/beta/SKILL.md','beta');
assert.equal(run(hub,['--target','claude'],2).claude.mcp.status,'local-change');
assert(!exists('H/.claude/skills/beta'));
assert.throws(()=>sync('--rollback',b.batch,'--apply'));
assert(read(user).includes('private-value'));
assert(!JSON.stringify(cli('--history')).includes('private-value'));
console.log('通过：预检阻断、无变化不留批次、预览与回滚、回滚前复核、历史不含配置值');
// 仅改动隔离工具，模拟写入完毕、提交清单前崩溃。
const original=read(hub);
write(hub,original.replace('if(next)state[key]=next;', "throw Error('注入故障');if(next)state[key]=next;"));
write('H/.codex/config.toml','[other]\na = 1\n');
const failed=run(hub,['--target','codex'],2);
assert(failed.codex.error.includes('撤销'));
assert(!exists('H/.codex/skills/beta'));
assert.equal(read('H/.codex/config.toml'),'[other]\na = 1\n');
assert(!json('B/_tools/managed-state.json').codex);
write(hub,original);
assert(sync('--target','codex').codex.batch);
console.log('通过：写入后故障自动回滚，另一端状态不受影响');
const dir='P/工程/测试/context/';
write(dir+'元数据.json',{agent:'Codex',conversationId:'demo'});
write(dir+'对话记录.md','你好，历史检索\n密钥 token=private-value');
write('P/工程/a.v','hello');
write('external/core.cjs','orig');
write('P/_tools/related-sources.json',{工程:{lib:f('external')}});
assert.equal(cli('--search','历史检索').total,1);
assert(!JSON.stringify(cli('--search','密钥')).includes('private-value'));
assert.equal(cli('--capture','工程').tracked,2);
const first=cli('--maintain','工程');
assert.deepEqual(first.errors,[]);
assert.equal(first.sessions,1);
const locked=cli('--versions','alpha').locked;
assert.equal(cli('--assets').assets.find(x=>x.name==='alpha').status,'aligned');
write('external/core.cjs','edited');
write('B/skill/alpha/SKILL.md','edited');
assert.deepEqual(cli('--maintain','工程').modified,['alpha']);
assert.deepEqual(cli('--changes','工程').diff.changed,['@lib/core.cjs']);
assert.deepEqual(cli('--last-changes','工程').diff.changed,['@lib/core.cjs']);
assert.equal(cli('--versions','alpha').versions.length,2);
const copy=cli('--restore-version','alpha',locked,'--apply');
assert.equal(fs.readFileSync(path.join(copy.copy,'SKILL.md'),'utf8'),'alpha');
assert.equal(read('B/skill/alpha/SKILL.md'),'edited');
console.log('通过：自动维护、外部源码、手动基准隔离、搜索与敏感行隐藏、版本锁、资产清单、恢复独立副本');
const old='2026-12-17T06-13-57-044Z_工程__早期';
const fields={conversationId:'old',projectName:'工程',sessionName:'早期'};
const oldDir='P/_archive/deleted/antigravity/'+old;
write(oldDir+'/context/元数据.json',{...fields,brainDir:'old'});
write(oldDir+'/.deleted-meta.json',{...fields,originalPath:path.join(ctx.projectRoot,ctx.bucketDirName,'工程','早期'),
  deletedDetectedAt:'2026-12-17T06:13:57.044Z',purgeAfter:'2026-12-24T06:13:57.044Z'});
assert(!api('--migrate-legacy',old).migrated);
const migrated=api('--migrate-legacy',old,'--apply');
assert(migrated.migrated&&exists(oldDir));
assert.throws(()=>api('--migrate-legacy',old,'--apply'));
assert(api('--restore-session',migrated.archive,'--apply').restored);
assert(exists(oldDir)&&exists('P/工程/早期/context/元数据.json'));
assert(cli('--history').some(x=>x.kind==='migrate-session'));
console.log('通过：旧档预览、迁移、重复拦截、恢复与原件保留');


const eligible='2026-12-17T06-13-57-048Z_工程__另一会话';
const v={conversationId:'other',projectName:'工程',sessionName:'另一会话'};
const sub='P/_archive/deleted/antigravity/'+eligible;
write(sub+'/context/元数据.json',{...v,brainDir:f('data/other')});
write(sub+'/.deleted-meta.json',{...v,originalPath:path.join(ctx.projectRoot,ctx.bucketDirName,'工程','另一会话'),
  deletedDetectedAt:'2026-12-17T06:13:57.048Z',purgeAfter:'2026-12-24T06:13:57.048Z'});
assert.equal(api('--upgrade-legacy').copied,1);
assert.equal(api('--upgrade-legacy').copied,0);
assert(exists(sub)&&api('--bin').items.some(x=>x.protected));
// 轻量模式，旧配置不含开关时也不得隐式启用后台进程。
assert.equal(cfg.backgroundMaintenance,false);
cfg.enabledAgents=['claude','codex'];
delete cfg.backgroundMaintenance;
write('P/_tools/awo-config.json',cfg);
assert.equal(ss.buildRuntimeContext('codex').backgroundMaintenance,false);
const stamp=fs.statSync(f('P/_tools/maintenance/last-run.json')).mtimeMs;
write('external/core.cjs','changed again');
const maintenance='P/_tools/maintenance/';
const snapshot=()=>fs.readdirSync(f(maintenance)).map(n=>[n,fs.statSync(f(maintenance+n)).mtimeMs]);
const initial=snapshot();
cp.execFileSync(process.execPath,[f('P/_tools/awo.cjs'),'--background','工程'],{windowsHide:true});
assert.deepEqual(snapshot(),initial);
// 记录模拟 Hook 实际调用后台进程的次数。
write('observe.cjs',`const cp=require('node:child_process'),old=cp.spawn;
cp.spawn=(cmd,args,opts)=>{
  if(args.includes('--background'))require('node:fs').appendFileSync('spawn-count','1');
  return old(cmd,args,opts);
};`);
write('lite.jsonl',read('P/fixtures/codex.jsonl').replaceAll('00000000-0000-4000-8000-000000000002','lite-session'));
const hook=()=>cp.execFileSync(process.execPath,['-r',f('observe.cjs'),f('P/_tools/sync-session.cjs'),'--agent','codex'],{
  cwd:tmp,windowsHide:true,input:JSON.stringify({session_id:'lite-session',title:'轻量模式',cwd:f('P/工程'),
    transcript_path:f('lite.jsonl')})});
hook();
assert(!exists('spawn-count'));
assert.deepEqual(snapshot(),initial);
assert(json('P/工程/项目索引.json').sessions.some(r=>r.conversationId==='lite-session'));
assert(cli('--search','轻量模式').total>0);
write('B/skill/alpha/SKILL.md','第三版');
assert.equal(cli('--versions','alpha').versions.length,2);
assert.equal(cli('--snapshot-skills').recorded,2);
assert.equal(cli('--versions','alpha').versions.length,3);
assert.equal(fs.statSync(f(maintenance+'last-run.json')).mtimeMs,stamp);
console.log('通过：默认无额外后台进程，项目索引、即时搜索及独立版本快照可用');
cfg.backgroundMaintenance=true;
write('P/_tools/awo-config.json',cfg);
hook();
assert.equal(read('spawn-count'),'1');
const start=Date.now();
while(fs.statSync(f('P/_tools/maintenance/last-run.json')).mtimeMs===stamp && Date.now()-start<6000)
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)),0,0,100);
assert(fs.statSync(f('P/_tools/maintenance/last-run.json')).mtimeMs>stamp);
assert.deepEqual(json('P/_tools/maintenance/last-run.json').errors,[]);
console.log('通过：自动迁移仅一次，显式启用后台维护后任务执行并记录结果');

// 统计输出目录枚举次数，避免用机器负载相关的时间阈值判断性能。
const project=f('P/增量');
for(let i=0;i<20;i++){
  write('P/增量/会话'+i+'/context/元数据.json',{conversationId:String(i),updatedAt:'2026-01-01'});
  write('P/增量/会话'+i+'/output/文档/初稿.txt','1');
}
const scan=(active)=>{
  const original=fs.readdirSync;
  let calls=0;
  fs.readdirSync=function(dir,...args){
    if(String(dir).split(path.sep).includes('output'))calls++;
    return original.call(this,dir,...args);
  };
  try {return {data:ss.refreshSharedProjectIndex(project,'增量',active),calls};}
  finally {fs.readdirSync=original;}
};
const full=scan();
const pause=()=>Atomics.wait(new Int32Array(new SharedArrayBuffer(4)),0,0,20);
pause();
const baseline=scan();
const fast=scan('会话0');
assert.equal(full.calls,40);
assert.equal(fast.calls,2);
assert.deepEqual(fast.data.sessions,baseline.data.sessions);
pause();
write('P/增量/会话3/output/文档/外部修改.txt','2');
write('P/增量/会话4/context/元数据.json',{conversationId:'4',updatedAt:'2026-01-02'});
fs.renameSync(f('P/增量/会话5'),f('移出'));
const changed=scan('会话0');
assert.equal(changed.data.totalSessions,19);
assert.equal(changed.calls,6);
assert.deepEqual(changed.data.sessions,scan().data.sessions);
write('P/增量/项目索引.json','{');
assert.equal(scan('会话0').calls,38);
console.log('通过：20 个会话成果目录枚举 '+full.calls+' → '+fast.calls+' 次，外部嵌套变动、会话移走、索引损坏均与全量刷新一致');

