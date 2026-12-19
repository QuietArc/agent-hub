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
const stamp=fs.statSync(f('P/_tools/maintenance/last-run.json')).mtimeMs;
write('external/core.cjs','changed again');
require('../scripts/core/events.cjs').schedule(ctx,{sessionDir:f('P/工程/测试'),containerName:'工程',isSharedProject:true});
const start=Date.now();
while(fs.statSync(f('P/_tools/maintenance/last-run.json')).mtimeMs===stamp && Date.now()-start<6000)
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)),0,0,100);
assert(fs.statSync(f('P/_tools/maintenance/last-run.json')).mtimeMs>stamp);
assert.deepEqual(json('P/_tools/maintenance/last-run.json').errors,[]);
console.log('通过：自动迁移仅一次，静默后台任务完成并记录结果');

