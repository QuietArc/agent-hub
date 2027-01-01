'use strict';
// 全部写入独立临时目录，失败时保留样本便于排查。
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const assert = require('node:assert/strict');
const { execFileSync } = require('node:child_process');
const base = path.resolve(__dirname, '..');
const tmp = fs.mkdtempSync(path.join(process.env.AWO_TEST_TEMP || os.tmpdir(), 'awo-regression-'));
const p = (...parts) => path.join(tmp, ...parts);
const mkdir = dir => fs.mkdirSync(dir, {recursive: true});
function write(file, value) {
  mkdir(path.dirname(file));
  fs.writeFileSync(file, typeof value === 'string' ? value : JSON.stringify(value));
}
const read = file => fs.readFileSync(file, 'utf8');
const json = file => JSON.parse(read(file));
const root = p('Project');
const project = p('Project/甲');
const file = p('Project/甲/a.txt');
const registry = p('Project/_tools/project-registry.json');
const client = p('home/.claude.json');
const archive = p('Project/_archive/deleted-projects');
const config = p('Project/_tools/awo-config.json');
for (const key of Object.keys(process.env)) {
  if (key.startsWith('AWO_')) delete process.env[key];
}
Object.assign(process.env, {
  AWO_PROJECT_ROOT: root, AWO_CONFIG_FILE: config, AWO_TEST_HOME: p('home'),
  AI_AGENT_PLUGIN_ROOT: p('Plugin'), CODEX_HOME: p('home/.codex'),
  DSH_HOME: p('home/.dsh'), AWO_IGNORE_PROCESS_CHECK: '1',
  AWO_SESSIONS_ROOT: p('sessions'), AWO_AGY_SUMMARY_DB: p('no.db'),
});
const template = key => path.join(base, 'templates', 'sync-' + key + '-template.cjs');
function cli(key, args, input = '') {
  return execFileSync(process.execPath, [template(key), ...args],
    {cwd:tmp, input, encoding:'utf8', stdio:'pipe'});
}
const run = (...args) => JSON.parse(cli('projects',args));
function removeEntry() {
  const state = json(client);
  delete state.projects[project];
  write(client,state);
}
function advance() {
  const r = json(registry);
  r.projects['甲'].pending.claude.since -= 61000;
  write(registry,r);
}

function projects() {
  const agents = ['claude','antigravity','codex','deepseekharness'];
  write(config,{enabledAgents:agents, projectDeleteConfirmSeconds:1});
  write(client,{projects:{}});
  write(p('home/.codex/.codex-global-state.json'),{'local-projects':{}});
  mkdir(p('home/.gemini/config'));
  mkdir(p('home/.dsh'));
  write(file,'test');
  mkdir(p('Project/乙'));
  run();
  const status = run('--status');
  for (const k of agents) assert.equal(status.perAgent[k].registeredSharedProjects.length,2,k);
  assert.equal(status.confirmSeconds,60);
  const before = json(client);
  removeEntry();
  run();
  assert.equal(run('--status').pending.length,1);
  run();
  assert(!json(client).projects[project]);
  assert.equal(read(file),'test');
  write(client,before);
  run();
  assert.equal(run('--status').pending.length,0);
  removeEntry();
  run();
  advance();
  write(client,'{');
  run();
  assert.equal(run('--status').pending.length,0);
  assert.equal(read(file),'test');
  write(client,{projects:{}});
  run();
  assert(json(client).projects[project]);
  // 验证：客户端残留非共享目录（totalRecords > 0）但共享项目全空时仍触发熔断，不误归档也不删其他端
  write(client,{projects:{[p('UnrelatedDir')]:{}}});
  run();
  assert.equal(run('--status').pending.length,0);
  assert.equal(read(file),'test');
  assert(json(client).projects[project]);
  // 验证：该端仍保留至少 1 个共享项目时，一次缺失多数项目时只提示人工复核，不扩大删除
  mkdir(p('Project/丙'));
  run();
  const threeState = json(client);
  delete threeState.projects[project];
  delete threeState.projects[p('Project/乙')];
  write(client, threeState);
  run();
  assert.equal(run('--status').pending.length,2);
  assert(run('--status').pending.every(x=>x.missingSince.claude.review));
  write(client, { projects: { [project]: {}, [p('Project/乙')]: {}, [p('Project/丙')]: {} } });
  run();
  assert.equal(run('--status').pending.length,0);
  // 验证：Antigravity gitFolder.folderUri 格式项目可被正常识别，不会误判缺失
  const agyDir = p('home/.gemini/config/projects');
  for (const fname of fs.readdirSync(agyDir)) {
    const fp = path.join(agyDir, fname);
    const obj = json(fp);
    if (obj.name === '丙') {
      obj.projectResources = { resources: [{ gitFolder: { folderUri: obj.projectResources.resources[0].folderUri } }] };
      write(fp, obj);
    }
  }
  run();
  assert.equal(run('--status').pending.length, 0);
  assert(run('--status').perAgent.antigravity.registeredSharedProjects.includes('丙'));
  fs.rmdirSync(p('Project/丙'));
  run();
  console.log('通过：四端注册、等待不回填、重新出现、损坏读取、共享全空熔断、多项突降保护、Antigravity gitFolder 识别');

  removeEntry();
  run();
  advance();
  const result = run();
  assert.equal(result.archivedProjects.length,1);
  assert.equal(result.unregisteredFromPeers.length,3);
  const dest = result.archivedProjects[0].archivedTo;
  const restore = (...args) => run('--restore-project',path.basename(dest),...args);
  assert(!fs.existsSync(file));
  assert.equal(read(path.join(dest,'a.txt')),'test');
  assert(!restore().restored);
  assert.throws(()=>run('--restore-project','..','--apply'));
  mkdir(project);
  assert.throws(()=>restore('--apply'));
  fs.rmdirSync(project);
  assert(restore('--apply').restored);
  assert.equal(read(file),'test');
  run();
  assert(json(client).projects[project]);
  console.log('通过：模拟 61 秒后全局归档、三端移除、恢复预览、越界与同名保护、恢复重注册');

  function fixture(days) {
    const day = 86400000;
    const start = new Date(Date.now()-days*day);
    const name = '过期'+days;
    const location = path.join(archive,start.toISOString().replace(/[:.]/g,'-')+'_'+name);
    write(path.join(location,'.deleted-project-meta.json'), {
      projectName:name, originalPath:path.join(root,name), policy:'any-agent-archive',
      deletedDetectedAt:start.toISOString(), purgeAfter:new Date(+start+7*day).toISOString()
    });
    return location;
  }
  const bad = path.join(archive,'bad');
  mkdir(bad);
  fs.utimesSync(bad,1,1);
  const old = fixture(8);
  const recent = fixture(6);
  run();
  assert(!fs.existsSync(old) && fs.existsSync(recent) && fs.existsSync(bad));
  removeEntry();
  run();
  advance();
  fs.renameSync(project,p('old'));
  write(file,'replacement');
  run();
  assert.equal(read(file),'replacement');
  assert.equal(run('--status').pending.length,0);
  assert(json(client).projects[project]);
  run();
  assert.equal(read(file),'replacement');
  write(client,before);
  run();
  console.log('通过：到期清理、未到期和坏档保护、同名目录替换作废旧复核');
}

function sessions() {
  const ss = require(template('session'));
  const ctx = ss.buildRuntimeContext('codex');
  write(p('a/x'),'A');
  write(p('b/x'),'B');
  write(p('b/y'),'Y');
  fs.utimesSync(p('a/x'),1,1);
  ss.reconcileDuplicateSessionDirs([
    {sessionDir:p('b'),outputFiles:2},{sessionDir:p('a'),outputFiles:1}
  ],p('a'),ctx);
  assert.equal(read(p('a/x')),'A');
  assert.equal(read(p('a/y')),'Y');
  assert.equal(read(path.join(ctx.dupArchiveDir,fs.readdirSync(ctx.dupArchiveDir)[0],'x')),'B');
  assert(read(ctx.mergeLog).includes('conflicts=['));
  assert(JSON.parse(cli('session',['--self-test'])).ok);
  const previousLog = fs.existsSync(ctx.errorLog) ? read(ctx.errorLog) : '';
  const input = {cwd:project,session_id:'00000000-0000-4000-8000-000000000002',title:'隔离模拟会话',
    transcript_path:path.join(base,'fixtures/codex.jsonl')};
  const hook = () => assert.deepEqual(JSON.parse(cli('session',['--agent','codex'],JSON.stringify(input))),{});
  hook();
  const dir = json(ctx.mapFile)[input.session_id];
  assert.equal(path.dirname(dir),project);
  input.title = '显示标题变化';
  hook();
  assert.equal(json(ctx.mapFile)[input.session_id],dir);
  assert(json(path.join(project,'项目索引.json')).sessions.some(s=>s.conversationId===input.session_id));
  assert.equal(fs.existsSync(ctx.errorLog) ? read(ctx.errorLog) : '',previousLog);
  console.log('通过：会话自检、冲突保留与补缺、Hook、目录复用、索引');
}

function plugins() {
  write(p('Plugin/mcp/servers.json'),{mcpServers:{test:{command:'sample-value'}}});
  write(p('Plugin/skill/test/SKILL.md'),'ok');
  mkdir(p('Plugin/plugin/item'));
  mkdir(p('home/.codex/skills/test'));
  const snap = () => fs.readdirSync(tmp,{recursive:true}).map(x=>[x,fs.statSync(p(x)).mtimeMs]);
  const pre = snap();
  const raw = cli('plugins',['--target','codex','--dry-run']);
  const plan = JSON.parse(raw).targets.codex;
  assert(!raw.includes('sample-value'));
  assert(plan.plugins.skipped);
  assert.deepEqual(plan.skills.occupied,['test']);
  assert.deepEqual(plan.mcp.add,['test']);
  assert.throws(()=>cli('plugins',['--uninstall','--dry-run']));
  assert.deepEqual(snap(),pre);
  const api = require(template('plugins'));
  const state = p('state.json');
  api.writeJsonAtomic(state,{v:1});
  api.writeJsonAtomic(state,{v:2});
  write(state,'{');
  assert.deepEqual(api.readStateJsonStrict(state),{v:1});
  const lock = p('state.lock');
  assert.throws(()=>api.withFileLock(lock,()=>{throw Error('测试异常')}),/测试异常/);
  assert(!fs.existsSync(lock));
  console.log('通过：预览不写入、不输出配置值、状态备份恢复、异常释放锁');
}

console.log('独立测试目录',tmp);
projects();
sessions();
plugins();

function tools() {
  const source = p('export-source');
  const out = p('export-copy');
  write(path.join(source,'src/main.txt'),'hello');
  write(path.join(source,'temp/cache.txt'),'ignore');
  write(path.join(source,'会话/context/元数据.json'),{agent:'Codex',conversationId:'demo'});
  write(path.join(source,'会话/context/transcript.jsonl'),'private');
  write(path.join(source,'会话/output/result.txt'),'ok');
  write(path.join(source,'会话/.awo-restored.json'),{originalPath:source});
  const tool = (file,...args) => execFileSync(process.execPath,
    [path.join(base,'templates',file+'.cjs'),...args],{cwd:tmp,encoding:'utf8',stdio:'pipe'});
  tool('export-project','--source',source,'--dest',out);
  tool('export-project','--scan-only','--dest',out);
  assert(!fs.existsSync(path.join(out,'会话/.awo-restored.json')));
  assert.equal(read(path.join(out,'src/main.txt')).trim(),'hello');
  assert.equal(read(path.join(out,'会话/output/result.txt')).trim(),'ok');
  assert(!fs.existsSync(path.join(out,'会话/context/transcript.jsonl')));
  assert(!fs.existsSync(path.join(out,'temp/cache.txt')));
  assert.equal(read(path.join(source,'会话/context/transcript.jsonl')),'private');
  tool('migrate-v2-to-v3','--doctor');
  console.log('通过：导出副本、筛选、复扫、保留源文件与联接体检');
}
tools();

