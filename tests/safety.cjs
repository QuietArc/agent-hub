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
const common = require('../scripts/core/common.cjs');
function locks() {
  const lock=f('sample.lock');
  write('sample.lock',{pid:process.pid});
  fs.utimesSync(lock,1,1);
  assert.throws(()=>common.withFileLock(lock,()=>{}, {lockMaxWaitMs:40}),/超时/);
  const dead = cp.spawnSync(process.execPath,['-e',''],{windowsHide:true}).pid;
  write('sample.lock',{pid:dead});
  fs.utimesSync(lock,1,1);
  common.withFileLock(lock,()=>write('sample.lock',{pid:process.pid,token:'other'}));
  assert.equal(json('sample.lock').token,'other');
  console.log('通过：长任务锁保护、过期死进程回收、只释放自己的锁');
}
function bin() {
  const dir='P/工程/会话';
  write(dir+'/context/元数据.json',{agent:ctx.agentName,agentKey:ctx.agentKey,conversationId:'demo'});
  write(dir+'/output/item','ok');
  write('P/_tools/session-map/antigravity.json',{demo:f(dir)});
  fs.mkdirSync(path.join(ctx.sourceSessionsRoot,'live'),{recursive:true});
  fs.mkdirSync(path.join(ctx.sourceSessionsRoot,'demo'),{recursive:true});
  assert.equal(ss.pruneClientDeletedSessions('',ctx).archivedDeleted.length,0);
  fs.renameSync(path.join(ctx.sourceSessionsRoot,'demo'),f('outside'));
  assert.equal(ss.pruneClientDeletedSessions('',ctx).pending,1);
  assert(exists(dir));
  const checks='P/_tools/session-checks/antigravity.json';
  const state=json(checks);
  state.checks.demo.since-=61000;
  write(checks,state);
  assert.equal(ss.pruneClientDeletedSessions('',ctx).archivedDeleted.length,1);
  const bad='P/_archive/deleted/antigravity/bad';
  write(bad+'/.deleted-meta.json','{');
  fs.utimesSync(f(bad),1,1);
  ss.purgeExpiredDeletedArchives(7,ctx);
  assert(exists(bad));
  const list=api('--bin');
  assert.deepEqual(list.invalid,['bad']);
  assert.equal(list.items.length,1);
  const n=list.items[0].name;
  const restore=(...args)=>api('--restore-session',n,...args);
  const mark='P/_archive/deleted/antigravity/'+n+'/.deleted-meta.json';
  const m=json(mark);
  const legacy=n.slice(0,24)+'_旧工程__旧会话';
  const legacyDir='P/_archive/deleted/antigravity/'+legacy;
  const fields={conversationId:'old',projectName:'旧工程',sessionName:'旧会话'};
  write(legacyDir+'/context/元数据.json',{...fields,brainDir:'old'});
  write(legacyDir+'/.deleted-meta.json',{...fields,originalPath:path.join(ctx.projectRoot,ctx.bucketDirName,'旧工程','旧会话'),
    deletedDetectedAt:'2020-01-01',purgeAfter:'2020-01-08'});
  assert.deepEqual(api('--bin').legacy,[legacy]);
  ss.purgeExpiredDeletedArchives(7,ctx);
  assert(exists(legacyDir));
  write(mark,{...m,agentKey:'codex'});
  assert.equal(api('--bin').items.length,0);
  write(mark,m);
  write(dir+'/keep','untouched');
  assert.throws(()=>restore('--apply'));
  assert.equal(read(dir+'/keep'),'untouched');
  fs.renameSync(f(dir),f('occupied'));
  const past=Date.now()-8*86400000;
  const expired=n.replace(n.slice(0,24),new Date(past).toISOString().replace(/[:.]/g,'-'));
  fs.cpSync(path.join(ctx.deletedArchiveDir,n),path.join(ctx.deletedArchiveDir,expired),{recursive:true});
  write(mark.replace(n,expired),{...m,deletedDetectedAt:new Date(past).toISOString(),purgeAfter:new Date(past+7*86400000).toISOString()});
  assert.deepEqual(ss.purgeExpiredDeletedArchives(7,ctx),[expired]);
  assert(exists(mark) && exists(bad));
  assert(!restore().restored && !exists(dir));
  assert(restore('--apply').restored);
  ss.pruneClientDeletedSessions('',ctx);
  assert.equal(read(dir+'/output/item'),'ok');
  assert.equal(json('P/_tools/session-map/antigravity.json').demo,f(dir));
  console.log('通过：损坏与跨端拦截、预览恢复、映射复原、防重复归档');
}
function plugins() {
  const hub='B/_tools/sync-plugins.cjs';
  const registry='B/mcp/servers.json';
  const rules='B/_tools/distribution.json';
  const dest='H/.claude.json';
  const sync=(k,exit=0)=>run(hub,['--target',k],exit);
  write(registry,{mcpServers:{demo:{command:'one'}}});
  write(dest,{mcpServers:{demo:{command:'mine'}}});
  assert.equal(sync('claude',2).claude.mcp.status,'unmanaged-collision');
  assert.equal(json(dest).mcpServers.demo.command,'mine');
  write(dest,{projects:{}});
  write('H/.codex/config.toml','[unrelated]\nx = 1\n');
  write('H/.dsh/profiles/desktop/cordis.patch.yml','[]');
  for (const k of ['claude','codex','deepseekharness']) sync(k);
  const state=json('B/_tools/managed-state.json');
  delete state.claude.mcpDigest;
  write('B/_tools/managed-state.json',state);
  write(registry,{mcpServers:{demo:{command:'two'}}});
  assert.equal(sync('claude',2).claude.mcp.status,'unverified');
  assert.equal(json(dest).mcpServers.demo.command,'one');
  write(registry,{mcpServers:{demo:{command:'one'}}});
  sync('claude');
  assert(json('B/_tools/managed-state.json').claude.mcpDigest);
  write(registry,{mcpServers:{demo:{command:'two'}}});
  for (const k of ['claude','codex','deepseekharness']) sync(k);
  // 验证 DeepSeek Harness 客户端 YAML 自动折行与数组多行排版不会误报 local-change
  write(registry,{mcpServers:{demo:{command:'C:\\Demo\\long path\\demo.exe',args:['C:\\Users\\Example\\scripts\\run.mjs','--stdio']}}});
  sync('deepseekharness');
  const dshFile = 'H/.dsh/profiles/desktop/cordis.patch.yml';
  const wrappedDsh = read(dshFile)
    .replace('command: "C:\\\\Demo\\\\long path\\\\demo.exe"', 'command: "C:\\\\Demo\\\\long\n          path\\\\demo.exe"')
    .replace('args: ["C:\\\\Users\\\\Example\\\\scripts\\\\run.mjs", "--stdio"]', 'args:\n          [\n            "C:\\\\Users\\\\Example\\\\scripts\\\\\\\n              run.mjs",\n            "--stdio"\n          ]')
    .replace('# <<< MANAGED BY sync-plugins.cjs <<<', '\n# <<< MANAGED BY sync-plugins.cjs <<<');
  write(dshFile, wrappedDsh);
  assert.equal(sync('deepseekharness').deepseekharness.mcp.unchanged, true);
  write(registry,{mcpServers:{demo:{command:'two'}}});
  for (const k of ['claude','codex','deepseekharness']) sync(k);
  for (const [k,file] of [['claude',dest],['codex','H/.codex/config.toml'],['deepseekharness','H/.dsh/profiles/desktop/cordis.patch.yml']]) {
    assert(read(file).includes('two'));
    const changed = read(file).replace('two','private-value');
    write(file,changed);
    assert.equal(sync(k,2)[k].mcp.status,'local-change');
    assert.equal(read(file),changed);
  }
  write(registry,{mcpServers:{demo:{command:'three'}}});
  assert.equal(sync('claude',2).claude.mcp.status,'both-changed');
  assert(!read('B/_tools/managed-state.json').includes('private-value'));
  write('B/skill/alpha/SKILL.md','alpha');
  write('B/skill/beta/SKILL.md','beta');
  write(rules,{antigravity:{skills:['beta'],mcp:['demo']}});
  const filtered=sync('antigravity').antigravity;
  assert.deepEqual(filtered.skills.managed,['alpha']);
  assert.deepEqual(filtered.mcp.managed,[]);
  assert(exists('B/skill/beta/SKILL.md'));
  write(rules,{});
  assert.equal(sync('antigravity').antigravity.skills.managed.length,2);
  assert.equal(json('H/.gemini/config/skills.json').entries.length,1);
  console.log('通过：三种格式的源更新、本地变更保护、双改冲突、选择性分发与恢复默认');
}
function handoff() {
  const cli=(...args)=>run('P/_tools/awo.cjs',args);
  write('P/工程/src/a.v','old');
  write('P/工程/src/b.v','remove');
  assert.equal(cli('--changes','工程').baseline,null);
  assert(cli('--capture','工程').captured);
  write('P/工程/src/a.v','new');
  write('P/工程/会话/output/another','ignored');
  write('P/工程/c.v','new');
  fs.unlinkSync(f('P/工程/src/b.v'));
  const d=cli('--changes','工程').diff;
  assert.deepEqual(d.changed,['src/a.v']);
  assert.deepEqual(d.removed,['src/b.v']);
  assert.deepEqual(d.added,['c.v']);
  const health=run('P/_tools/awo.cjs',['--doctor'],2);
  assert(health.issues.length && health.agents.claude.mcp==='both-changed');
  console.log('通过：交接新增、修改、删除、会话排除及统一体检异常报告');
}
console.log(tmp);
locks();
bin();
plugins();
handoff();

