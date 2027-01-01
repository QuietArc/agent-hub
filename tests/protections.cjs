'use strict';
// 隔离模拟重装、同名重建、会话归属、专有资产冲突及体检。测试不访问实际客户端。
const fs = require('node:fs'), path = require('node:path'), cp = require('node:child_process');
const assert = require('node:assert/strict');
const {join} = path;
const base = path.resolve(__dirname,'..');
const tmp = fs.mkdtempSync(join(process.env.AWO_TEST_TEMP || require('node:os').tmpdir(),'guard-'));
const read = f => JSON.parse(fs.readFileSync(f,'utf8'));
const exists = fs.existsSync;
const mkdir = d => fs.mkdirSync(d,{recursive:true});
function write(file,value) {
  assert(path.resolve(file).startsWith(tmp+path.sep));
  mkdir(path.dirname(file));
  fs.writeFileSync(file,typeof value==='string'?value:JSON.stringify(value));
}
const template = name => join(base,'templates','sync-'+name+'-template.cjs');
function call(file,args,code=0,input='') {
  const res = cp.spawnSync(process.execPath,[file,...args],{encoding:'utf8',cwd:tmp,windowsHide:true,input});
  assert.equal(res.status,code,res.stderr || res.stdout.slice(0,500));
  return JSON.parse(res.stdout);
}
function setup() {
  for(const key of Object.keys(process.env)) if(key.startsWith('AWO_')) delete process.env[key];
  const dir=fs.mkdtempSync(join(tmp,'c-')), root=join(dir,'P'), home=join(dir,'H');
  const tools=join(root,'_tools'), cfg=join(tools,'awo-config.json'), reg=join(tools,'project-registry.json');
  const B=join(dir,'B'), codex=join(home,'.codex'), ag=join(home,'.gemini/config/projects');
  const cl=join(home,'.claude.json'), gs=join(codex,'.codex-global-state.json');
  const [a,b,c]=['甲','乙','丙'].map(n=>join(root,n));
  Object.assign(process.env,{
    AWO_PROJECT_ROOT:root,AWO_TEST_HOME:home,AWO_CONFIG_FILE:cfg,AI_AGENT_PLUGIN_ROOT:B,
    AWO_IGNORE_PROCESS_CHECK:'1',AWO_SESSIONS_ROOT:join(home,'sessions'),AWO_AGY_SUMMARY_DB:join(home,'empty.db'),
    CODEX_HOME:codex,DSH_HOME:join(home,'.dsh'),USERPROFILE:home,HOME:home,APPDATA:join(home,'AppData/Roaming'),
    LOCALAPPDATA:join(home,'AppData/Local'),TEMP:dir,TMP:dir
  });
  write(cfg,{enabledAgents:['antigravity','codex','claude'],projectRoot:root});
  write(cl,{projects:{}});write(gs,{'local-projects':{}});mkdir(ag);mkdir(join(home,'.claude'));
  for(const file of [a,b,c]) write(join(file,'payload.txt'),'原内容');
  const hub=require(template('projects')), ss=require(template('session'));
  const conf=hub.loadProjectSyncConfig(),ctx=ss.buildRuntimeContext('codex'),cc=ss.buildRuntimeContext('claude');
  assert.equal(conf.home,home);assert.equal(conf.registryFile,reg);
  assert.equal(ctx.projectRoot,root);assert.equal(cc.projectRoot,root);
  const run=()=>hub.syncSharedProjects();
  run();
  const remove=()=>{const data=read(cl);delete data.projects[a];write(cl,data);run();};
  const advance=()=>{
    const state=read(reg);
    for(const item of Object.values(state.projects)) for(const v of Object.values(item.pending||{})) v.since-=61000;
    write(reg,state);
    return run();
  };
  function sample(key,id,workspace=a,folder=dir) {
    const source=fs.readFileSync(join(base,'fixtures',key+'.jsonl'),'utf8')
      .replace(/00000000-0000-4000-8000-00000000000[23]/g,id)
      .replace(/\/workspace\/(demo-project|claude-demo)/g,()=>JSON.stringify(workspace).slice(1,-1));
    const file=join(folder,key+'-'+id+'.jsonl');
    write(file,source);
    return file;
  }
  const sync=(client,id,ws=a,all=false)=>ss.syncOneSession({
    cwd:ws,title:'工作记录',session_id:id,transcript_path:sample(client.agentKey,id,ws)
  },{skipAutoPrune:true,forceScanDuplicates:all},client);
  const cli=(...args)=>call(template('projects'),args);
  return {dir,root,tools,home,B,cfg,reg,ag,gs,cl,a,b,c,codex,ss,ctx,cc,run,remove,advance,sample,sync,cli};
}

function projectTests() {
  for (const mode of ['disappear','broken','partial']) {
    const {dir,home,a,b,c,cl,run,advance,cli}=setup();
    if (mode==='disappear') {
      fs.renameSync(cl,join(dir,'old.json'));fs.renameSync(join(home,'.claude'),join(dir,'old'));
      run();
    } else if (mode==='broken') {
      write(cl,'{');run();assert.equal(fs.readFileSync(cl,'utf8'),'{');
    }
    write(cl,{projects:{[a]:{}}});run();
    assert.equal(advance().archivedProjects.length,0);
    assert([a,b,c].every(exists));
    if (mode==='partial') assert(cli('--status').pending.every(x=>x.missingSince.claude.review));
    else assert([a,b,c].every(k=>read(cl).projects[k]));
  }
  {
    const {dir,a,cl,run,remove,advance,cli}=setup();
    remove();fs.renameSync(a,join(dir,'previous'));write(join(a,'new.txt'),'新内容');
    run();advance();
    assert(exists(join(a,'new.txt')) && read(cl).projects[a]);
    assert.equal(cli('--status').pending.length,0);
    remove();assert.equal(advance().archivedProjects.length,1);
  }
  {
    const {home,dir,a,b,cl,run,advance,cli}=setup();
    fs.renameSync(join(home,'.claude'),join(dir,'previousHome'));
    mkdir(join(home,'.claude'));
    const old=read(cl);delete old.projects[a];write(cl,old);
    run();advance();assert(exists(a) && read(cl).projects[a] && exists(b));
    fs.renameSync(cl,join(dir,'old.json'));run();run();assert(!exists(cl));
    const result=cli('--archive-project','甲','--apply');
    assert(result.removals.some(r=>r.agents.includes('claude')));
    fs.renameSync(join(dir,'old.json'),cl);run();
    assert(!read(cl).projects[a] && read(cl).projects[b]);
  }
  console.log('通过：客户端消失、损坏、部分恢复、离线撤销重试、同名替换、重新登记后正常删除');
  {
    const {dir,a,b,c,ag,gs,codex,run,remove,advance,cli}=setup();
    const files=fs.readdirSync(ag).map(f=>join(ag,f));
    const f=files.find(file=>read(file).name==='甲'),g=files.find(file=>read(file).name==='乙');
    const first=read(f),other=read(g).projectResources.resources[0];
    first.projectResources.resources.push({gitFolder:other});
    first.settings.test=true;write(f,first);fs.renameSync(g,join(dir,'old.json'));
    const ui={both:{rootPaths:[a,b]},third:{rootPaths:[c]}};
    write(gs,{'local-projects':ui});
    const {DatabaseSync}=require('node:sqlite');
    const file=join(codex,'state_5.sqlite'),sidebar=join(codex,'.codex-global-state.sqlite');
    const db=new DatabaseSync(file);
    db.exec('CREATE TABLE projects(id TEXT PRIMARY KEY,name TEXT); CREATE TABLE project_roots(project_id TEXT, position INTEGER, path TEXT)');
    db.prepare('INSERT INTO projects VALUES (?,?)').run('both','工程');
    for (const [i,v] of [a,b].entries()) db.prepare('INSERT INTO project_roots VALUES (?,?,?)').run('both',i,v);
    db.close();
    const sb=new DatabaseSync(sidebar);
    sb.exec('CREATE TABLE settings(scope TEXT,key TEXT,value TEXT)');
    sb.prepare('INSERT INTO settings VALUES (?,?,?)').run('u','local-projects',JSON.stringify(ui));sb.close();
    run();assert.deepEqual(cli('--status').pending,[]);
    remove();assert.equal(advance().archivedProjects.length,1);
    run();assert.equal(advance().archivedProjects.length,0);
    assert(!exists(a) && exists(b) && exists(c));
    assert.deepEqual(read(f).projectResources.resources,[{gitFolder:other}]);assert(read(f).settings.test);
    assert.deepEqual(read(gs)['local-projects'].both.rootPaths,[b]);
    const main=new DatabaseSync(file,{readOnly:true}), side=new DatabaseSync(sidebar,{readOnly:true});
    assert.equal(main.prepare('SELECT id FROM projects').get().id,'both');
    assert.deepEqual(main.prepare('SELECT path FROM project_roots').all().map(r=>r.path),[b]);
    assert.deepEqual(JSON.parse(side.prepare('SELECT value FROM settings').get().value).both.rootPaths,[b]);
    main.close();side.close();
    assert.deepEqual(cli('--status').pending,[]);
  }
  console.log('通过：反重力、Codex JSON、模拟主库和侧栏库多目录只移除指定项');
}

function sessionTests() {
  {
    const {root,a,ss,ctx,cc,sync}=setup();
    const first=sync(ctx,'same').sessionDir;
    const f=join(first,'context/transcript.jsonl'), original=fs.readFileSync(f);
    const second=sync(cc,'same').sessionDir;
    assert.notEqual(first,second);
    assert.equal(sync(cc,'same',a,true).sessionDir,second);
    assert.equal(sync(ctx,'same',a,true).sessionDir,first);
    assert(original.equals(fs.readFileSync(f)));
    assert.equal(read(join(second,'context/元数据.json')).agentKey,'claude');
    write(cc.mapFile,{same:first});
    assert.equal(sync(cc,'same').sessionDir,second);
    const chat=join(root,'Codex','甲');
    write(join(chat,'context/元数据.json'),{agent:'Codex',conversationId:'chat'});
    const real=sync(ctx,'outside',chat);
    assert(!real.isSharedProject);assert.equal(real.containerName,'Codex');
    const other=join(root,'Codex','乙');
    fs.symlinkSync(join(root,'乙'),other,'junction');
    assert.equal(ss.resolveProjectOrBucket([other],ctx).containerName,'乙');
    fs.unlinkSync(other);fs.symlinkSync(a,other,'junction');
    assert(!ss.resolveProjectOrBucket([other],ctx).isSharedProject);
    fs.unlinkSync(other);
  }
  {
    const {a,run,cli,ctx,sync}=setup();
    sync(ctx,'old');const {archived}=cli('--archive-project','甲','--apply');
    assert.equal(sync(ctx,'old').reason,'missing-project');assert(!exists(a));
    write(join(a,'new.txt'),'新');run();
    assert(sync(ctx,'old').skipped);assert(sync(ctx,'old',a,true).skipped);
    assert(sync(ctx,'unmapped',a,true).skipped);
    assert.deepEqual(fs.readdirSync(a),['new.txt']);assert(exists(archived.archivedTo));
  }
  console.log('通过：跨端同 ID、错误映射、散聊同名、联接精确匹配、旧窗口及批量导入隔离');
  for (const mode of ['partial','empty','restore','replace','single']) {
    const {a,dir,ss,ctx,sync,sample,run,cli}=setup();
    const source=ctx.sourceSessionsRoot;
    const one=sync(ctx,'old1').sessionDir,two=sync(ctx,'old2').sessionDir;
    const x=sample('codex','old1',a,source),y=sample('codex','old2',a,source);
    sample('codex','keep',a,source);
    const check=()=>ss.pruneClientDeletedSessions('',ctx);
    const file=join(ctx.toolsDir,'session-checks/codex.json');
    assert.equal(check().archivedDeleted.length,0);
    if (mode==='replace') {
      fs.renameSync(source,join(dir,'past'));
      sample('codex','old2',a,source);sample('codex','keep',a,source);
    } else {
      fs.renameSync(x,join(dir,'old1.log'));
      if(mode==='restore') {
        const {archived}=cli('--archive-project','甲','--apply');
        cli('--restore-project',path.basename(archived.archivedTo),'--apply');run();
      }
      if(mode==='partial')fs.renameSync(y,join(dir,'old2.log'));
      if(mode==='empty'){
        fs.renameSync(source,join(dir,'past'));
        assert(check().skipped);
        fs.renameSync(join(dir,'past'),source);
      }
    }
    const first=check();
    assert.equal(first.archivedDeleted.length,0);
    assert.equal(first.pending,mode==='single'?1:0);
    const state=read(file);
    for(const item of Object.values(state.checks)) if(item.since)item.since-=61000;
    write(file,state);
    assert.equal(check().archivedDeleted.length,mode==='single'?1:0);
    assert.equal(exists(one),mode!=='single');assert(exists(two));
  }
  {
    const {a,ctx,ss,sample,sync}=setup();
    const old=sync(ctx,'untouched').sessionDir;
    const fresh=sample('codex','fresh',a,ctx.sourceSessionsRoot);
    ss.syncOneSession({session_id:'fresh',cwd:a,transcript_path:fresh},{},ctx);
    assert(exists(old));
  }
  console.log('通过：缺失复核、空库、换库、批量缺失、整项目恢复、正常单条归档与首次接入');
}

function pluginsTests() {
  const {home,B,cfg,cl,a}=setup(), target=join(home,'.claude');
  const skill=join(target,'skills/shared'),plug=join(target,'plugins/item');
  const privateDir=join(home,'private'), privatePrefix=join(B,'skill-private/alone');
  write(join(B,'skill/shared/SKILL.md'),'公共');
  write(join(B,'plugin/item/file.txt'),'公共');
  write(join(B,'mcp/servers.json'),{mcpServers:{shared:{command:'shared'}}});
  write(cl,{...read(cl),mcpServers:{local:{command:'private'}}});
  const api=(args,code)=>call(template('plugins'),args,code);
  const hook=()=>api(['--target','claude','--hook']);
  const preview=()=>api(['--dry-run','--target','enabled']).targets;
  const sync=()=>api(['--target','claude']);
  const uninstall=code=>api(['--target','claude','--uninstall'],code);
  const set=enabledAgents=>write(cfg,{...read(cfg),enabledAgents});
  const original=read(cfg);
  write(cfg,'{');
  assert.deepEqual(call(template('projects'),['--hook']),{});
  assert.deepEqual(call(template('session'),['--agent','claude'],0,JSON.stringify({session_id:'invalid',cwd:a})),{});
  hook();assert(!exists(skill) && !exists(plug) && !exists(join(a,'项目索引.json')));
  write(cfg,original);
  set(['codex']);assert.deepEqual(Object.keys(preview()),['codex']);hook();
  assert(!exists(skill) && !exists(plug));assert(!read(cl).mcpServers.shared);
  const output=call(template('session'),['--agent','claude'],0,JSON.stringify({session_id:'paused',cwd:a}));
  assert.deepEqual(output,{});assert(!exists(join(a,'项目索引.json')));
  set([]);assert.deepEqual(preview(),{});hook();assert(!exists(skill));
  set(['claude']);
  mkdir(path.dirname(skill));mkdir(path.dirname(plug));
  write(join(privateDir,'SKILL.md'),'专有');write(join(privatePrefix,'SKILL.md'),'专有');
  const third=join(target,'skills/alone');
  fs.symlinkSync(privateDir,skill,'junction');fs.symlinkSync(privateDir,plug,'junction');
  fs.symlinkSync(privatePrefix,third,'junction');
  const plan=preview().claude;
  assert(plan.blocked);
  assert.deepEqual(plan.skills.linkConflicts,['shared']);
  assert.deepEqual(plan.plugins.linkConflicts,['item']);
  hook();assert.equal(fs.realpathSync(skill),privateDir);assert.equal(fs.realpathSync(plug),privateDir);
  fs.unlinkSync(skill);fs.unlinkSync(plug);
  sync();
  assert.equal(fs.realpathSync(skill),join(B,'skill/shared'));assert.equal(fs.realpathSync(plug),join(B,'plugin/item'));
  assert.equal(read(cl).mcpServers.local.command,'private');assert.equal(read(cl).mcpServers.shared.command,'shared');
  fs.unlinkSync(skill);fs.symlinkSync(privateDir,skill,'junction');
  uninstall(2);assert.equal(fs.realpathSync(skill),privateDir);assert(exists(plug));
  fs.unlinkSync(skill);fs.symlinkSync(join(B,'skill/shared'),skill,'junction');
  uninstall(0);hook();api(['--target','enabled']);
  assert(!exists(skill) && !exists(plug));assert(preview().claude.paused);
  assert(exists(join(B,'skill/shared/SKILL.md')) && exists(join(B,'plugin/item/file.txt')));
  assert.equal(read(cl).mcpServers.local.command,'private');assert(!read(cl).mcpServers.shared);
  assert.equal(fs.realpathSync(third),privatePrefix);
  sync();assert(exists(skill) && exists(plug));assert(!preview().claude.paused);
  for(const link of [skill,plug,third])fs.unlinkSync(link);
  set(['antigravity']);
  const shell=join(home,'.gemini/config/plugins/item');
  write(join(B,'plugin/item/sub/x.txt'),'子目录');
  api(['--target','antigravity']);
  const sub=join(shell,'sub');
  assert.equal(fs.realpathSync(sub),join(B,'plugin/item/sub'));
  fs.unlinkSync(sub);fs.symlinkSync(privateDir,sub,'junction');
  assert(preview().antigravity.blocked);
  api(['--target','antigravity','--uninstall'],2);
  assert.equal(fs.realpathSync(sub),privateDir);
  fs.unlinkSync(sub);
  console.log('通过：同名和路径相似的专有联接、嵌套联接、预览、卸载、旧启动脚本、空名单、手工恢复、专有 MCP');
}
function doctorTests() {
  const {B,root,tools,ctx,sync,cli,cfg,b,c}=setup();
  for(const key of ['plugins','session','projects']) {
    write(join(key==='plugins'?join(B,'_tools'):tools,'sync-'+key+'.cjs'),fs.readFileSync(template(key),'utf8'));
  }
  for(const key of ['awo','migrate-v2-to-v3'])write(join(tools,key+'.cjs'),fs.readFileSync(join(base,'templates',key+'.cjs'),'utf8'));
  fs.cpSync(join(base,'fixtures'),join(root,'fixtures'),{recursive:true});
  write(join(B,'mcp/servers.json'),{mcpServers:{}});
  write(cfg,{...read(cfg),enabledAgents:['codex']});
  sync(ctx,'archive');sync(ctx,'active',b);
  cli('--archive-project','甲','--apply');
  const map=read(ctx.mapFile);
  map.missing=join(c,'missing');map.conflict=map.active;map.old=join(c,'legacy');
  write(join(map.old,'context/元数据.json'),{conversationId:'old'});
  write(ctx.mapFile,map);
  const before=fs.readFileSync(ctx.mapFile);
  const res=call(join(tools,'awo.cjs'),['--doctor'],2);
  assert.deepEqual(res.agents.codex.mappingHealth,{active:1,archived:1,missing:1,unknownOwner:1,conflict:1,pending:0,held:0});
  assert(before.equals(fs.readFileSync(ctx.mapFile)));
  console.log('通过：体检区分有效、整项目归档、目录缺失、归属不明与冲突，未修改映射');
}
function sourceTests() {
  const {DatabaseSync}=require('node:sqlite');
  for(const mode of ['main-gone','sidebar-gone','sidebar-only','bad-shape','agree']) {
    const {dir,root,codex,gs,cl,run,reg,a,advance,cli}=setup();
    for(let i=4;i<=8;i++)write(join(root,'p'+i,'data'),'样本');
    run();
    const all=read(gs)['local-projects'],id=Object.keys(all).find(k=>all[k].rootPaths[0]===a);
    const main=join(codex,'state_5.sqlite'),side=join(codex,'.codex-global-state.sqlite');
    const db=new DatabaseSync(main),sb=new DatabaseSync(side);
    db.exec('CREATE TABLE projects(id TEXT PRIMARY KEY,name TEXT); CREATE TABLE project_roots(project_id TEXT,position INTEGER,path TEXT)');
    for(const [k,v] of Object.entries(all)){
      db.prepare('INSERT INTO projects VALUES (?,?)').run(k,v.name);
      db.prepare('INSERT INTO project_roots VALUES (?,?,?)').run(k,0,v.rootPaths[0]);
    }
    sb.exec('CREATE TABLE settings(scope TEXT,key TEXT,value TEXT)');
    sb.prepare('INSERT INTO settings VALUES (?,?,?)').run('user','local-projects',JSON.stringify(all));
    delete all[id];write(gs,{'local-projects':all});
    run();
    const status=cli('--status');
    assert.deepEqual(status.perAgent.codex.sourceCounts,{json:7,main:8,sidebar:8});
    assert.deepEqual(status.perAgent.codex.disagreement,['甲']);
    assert(!status.pending.length);
    if(mode!=='main-gone')db.prepare('DELETE FROM project_roots WHERE project_id=?').run(id);
    if(!['main-gone','sidebar-only'].includes(mode))sb.prepare('UPDATE settings SET value=?').run(JSON.stringify(all));
    db.close();sb.close();
    if(mode==='main-gone')fs.renameSync(main,join(dir,'old.sqlite'));
    if(mode==='sidebar-gone')fs.renameSync(side,join(dir,'old.sqlite'));
    if(mode==='bad-shape')write(gs,{'local-projects':{...all,[id]:{rootPaths:a}}});
    run();
    assert.equal(Object.keys(read(reg).projects['甲'].pending).length,mode==='agree'?1:0);
    assert.equal(advance().archivedProjects.length,mode==='agree'?1:0);
    assert.equal(exists(a),mode!=='agree');assert.equal(!!read(cl).projects[a],mode!=='agree');
  }
  {
    const {root,cl,ag,a,b,run,advance}=setup();
    const old=join(root,'Antigravity','同名'),top=join(root,'同名'),file=join(ag,'chat.json');
    const adapter=require(join(base,'scripts/adapters/antigravity.cjs'));
    write(join(old,'context/元数据.json'),{agentKey:'antigravity',conversationId:'chat'});
    const entry={id:'chat',name:'原散聊',projectResources:{resources:[{folderUri:adapter.toAntigravityFolderUri(old)}]}};
    write(file,entry);run();write(join(top,'keep'),'项目');run();
    assert.deepEqual(read(file),entry);
    for(let i=5;i<=8;i++) write(join(root,'p'+i,'keep'),'项目');
    run();
    const data=read(cl);delete data.projects[a];delete data.projects[b];write(cl,data);run();
    assert.equal(advance().archivedProjects.length,0);assert(exists(a)&&exists(b));
  }
  console.log('通过：三份项目清单分歧、来源消失、格式异常、正常删除、6/8 部分恢复与真实散聊入口');
}

function logTests() {
  const {a,dir,root,ss,ctx,reg,sync,sample,codex}=setup();
  const id='normal',one=sync(ctx,id).sessionDir,raw=join(one,'context/transcript.jsonl');
  const md=join(one,'context/对话记录.md'),meta=join(one,'context/元数据.json');
  const saved=[raw,md,meta].map(f=>fs.readFileSync(f));
  const full=join(one,'temp/transcript_full.jsonl');
  assert(!exists(full));
  const cmd=()=>call(template('session'),['--agent','codex','--full-transcript',id]);
  assert.equal(cmd().file,full);assert(saved[0].equals(fs.readFileSync(full)));
  const other=sample('codex','wrong'),empty=join(dir,'empty.jsonl'),broken=join(dir,'broken.jsonl');
  write(empty,'');write(broken,saved[0].toString()+'\n{');
  const send=f=>ss.syncOneSession({session_id:id,cwd:a,transcript_path:f,last_assistant_message:'迟到'},{skipAutoPrune:true},ctx);
  for(const file of [empty,other,broken,undefined]) {
    assert(send(file).skipped);
    for(const [i,f] of [raw,md,meta].entries())assert(saved[i].equals(fs.readFileSync(f)));
  }
  const rename=fs.renameSync;
  fs.renameSync=(src,dst,...args)=>{
    if(dst.endsWith('transcript.jsonl'))throw Error('模拟写入中断');
    return rename(src,dst,...args);
  };
  try {assert.throws(()=>sync(ctx,'interrupted'),/模拟写入中断/);} finally {fs.renameSync=rename;}
  const mapped=read(ctx.mapFile).interrupted;
  assert(ss.validSessionTarget(mapped,'interrupted',ctx));assert.equal(sync(ctx,'interrupted').sessionDir,mapped);
  const dbfile=join(codex,'state_5.sqlite'),db=new (require('node:sqlite').DatabaseSync)(dbfile);
  db.exec('CREATE TABLE projects(id TEXT PRIMARY KEY,name TEXT); CREATE TABLE project_roots(project_id TEXT,position INTEGER,path TEXT); CREATE TABLE threads(id TEXT,rollout_path TEXT,cwd TEXT,title TEXT,first_user_message TEXT)');
  const src=sample('codex',id,a,ctx.sourceSessionsRoot);
  db.prepare('INSERT INTO threads VALUES (?,?,?,?,?)').run(id,src,a,'标题','问题');db.close();
  const payload={session_id:id,cwd:a,transcript_path:src};
  ss.syncOneSession(payload,{},ctx);
  for(let i=0;i<100;i++)mkdir(join(a,'ordinary'+i));
  const original={copyFileSync:fs.copyFileSync,lstatSync:fs.lstatSync,renameSync:fs.renameSync};
  let copies=0,stats=0,writes=0;
  fs.copyFileSync=(x,...args)=>{if(x===dbfile)copies++;return original.copyFileSync(x,...args)};
  fs.lstatSync=(x,...args)=>{if(String(x).includes('ordinary')&&String(x).endsWith(path.sep+'context'))stats++;return original.lstatSync(x,...args)};
  fs.renameSync=(x,y,...args)=>{if(y===reg)writes++;return original.renameSync(x,y,...args)};
  try {ss.syncOneSession(payload,{},ctx);}finally{Object.assign(fs,original);}
  assert.equal(copies,1);assert.equal(stats,100);assert.equal(writes,0);
  console.log('通过：日志为空、缺失、半截、ID 错配、按需全量、写入中断重试、单次快照和无变化免写入');
}

function historyProtectionTests() {
  for (const mode of ['file','archive','deleted']) {
    const {a,dir,ss,sync,sample,codex,tools}=setup();
    delete process.env.AWO_SESSIONS_ROOT;
    const ctx=ss.buildRuntimeContext('codex'),id='old',src=ctx.sourceSessionsRoot;
    const one=sync(ctx,id).sessionDir;
    const file=sample('codex',id,a,src);
    sample('codex','keep',a,src);
    const check=()=>ss.pruneClientDeletedSessions('',ctx);
    const chk=join(tools,'session-checks/codex.json');
    function threads(remove) {
      const db=new (require('node:sqlite').DatabaseSync)(join(codex,'state_5.sqlite'));
      if(remove)db.exec("DELETE FROM threads WHERE id='old'");
      else db.exec("CREATE TABLE threads(id TEXT); INSERT INTO threads VALUES('old'),('keep')");
      db.close();
    }
    if(mode==='file')threads(false);
    check();
    if(mode==='file')threads(true);
    if(mode==='archive'){
      mkdir(join(codex,'archived_sessions'));
      fs.renameSync(file,join(codex,'archived_sessions',path.basename(file)));
    }
    if(mode==='deleted')fs.renameSync(file,join(dir,'removed.log'));
    check();
    const state=read(chk);
    for(const c of Object.values(state.checks)) if(c.since)c.since-=61000;
    write(chk,state);
    const final=check();
    if(mode!=='deleted'){assert(exists(one));assert.equal(final.archivedDeleted.length,0);continue;}
    const x=final.archivedDeleted[0];
    assert(!exists(one));
    const result=ss.syncOneSession({session_id:id,cwd:a,title:'工作记录',last_assistant_message:'迟到'},{skipAutoPrune:true},ctx);
    assert.equal(result.reason,'archived-session');assert(!exists(one));
    assert.equal(call(template('session'),['--agent','codex','--restore-session',path.basename(x.archivedTo)]).restored,false);
  }
  console.log('通过：客户端归档、主库漏记、迟到消息和恢复路径保护');
}

function pluginFilesTests() {
  const {B,home,dir}=setup(),key='antigravity';
  const root=join(home,'.gemini/config'),shell=join(root,'plugins/item'),file=join(shell,'main.txt');
  const src=join(B,'plugin/item/main.txt'),priv=join(root,'skills/shared/SKILL.md');
  const api=(...args)=>call(template('plugins'),['--target',key,...args]);
  const plan=()=>api('--dry-run').targets[key];
  write(src,'old');write(join(B,'mcp/servers.json'),{mcpServers:{}});
  write(join(B,'skill/shared/SKILL.md'),'公共');write(priv,'本机');
  assert(plan().blocked);api('--hook');assert(!exists(file));assert.equal(fs.readFileSync(priv,'utf8'),'本机');
  fs.renameSync(path.dirname(priv),join(root,'skills/local'));
  for(const arg of ['--dryrun','--apply','--target']){
    const bad=cp.spawnSync(process.execPath,[template('plugins'),'--target',key,arg],{cwd:dir,windowsHide:true});
    assert.notEqual(bad.status,0);assert(!exists(file));
  }
  api();assert.equal(fs.readFileSync(file,'utf8'),'old');
  const marker=join(shell,'.sync-managed.json'),old=read(marker);delete old.files;write(marker,old);
  assert(!plan().blocked);api();assert(read(marker).files['main.txt']);
  const when=new Date();write(src,'new');fs.utimesSync(file,when,when);fs.utimesSync(src,when,when);
  api('--hook');assert.equal(fs.readFileSync(file,'utf8'),'new');
  write(file,'own');assert(plan().blocked);api('--hook');assert.equal(fs.readFileSync(file,'utf8'),'own');
  write(file,'new');write(join(shell,'mine/settings'),'本机设置');
  assert(plan().blocked);api('--hook');
  call(template('plugins'),['--target',key,'--uninstall'],2);
  assert.equal(fs.readFileSync(join(shell,'mine/settings'),'utf8'),'本机设置');
  assert.equal(fs.readFileSync(src,'utf8'),'new');
  console.log('通过：同名专有 Skill、预览参数拼错、旧插件标记、等长更新、本地修改和卸载冲突');
}

function edgeTests() {
  {
    const {a,ag,run,advance,cfg,ss,ctx}=setup();
    const file=fs.readdirSync(ag).map(x=>join(ag,x)).find(f=>read(f).name==='甲');
    const good=read(file);
    for(const value of [{},{...good,projectResources:{resources:[{folderUri:'file:///bad%ZZ'}]}}]) {
      write(file,value);run();advance();assert(exists(a));
      write(file,good);run();
    }
    const home=process.env.DSH_HOME,ws=join(home,'storages/workspace.json');
    write(ws,{tables:{workspaces:{a:{path:''},b:{path:a}}}});
    assert.equal(require(join(base,'scripts/adapters/deepseekharness.cjs')).deepseekHarnessAdapter.readProjects({home}).reliable,false);
    write(cfg,{...read(cfg),deletedRetentionDays:'bad'});
    assert.throws(()=>run(),/归档保留期/);
    assert.throws(()=>ss.buildRuntimeContext('codex'),/归档保留期/);
    assert(exists(a));
  }
  {
    const {a,ss,dir,sample,home}=setup();
    const ctx=ss.buildRuntimeContext('antigravity');
    const file=sample('codex','target',a),payload={session_id:'target',cwd:a,transcript_path:file};
    const d=ss.syncOneSession(payload,{skipAutoPrune:true},ctx).sessionDir;
    const link=join(d,'output/artifacts'),outside=join(dir,'outside'),source=join(dir,'artifacts');
    write(join(outside,'data'),'本地');write(join(source,'data'),'异地文件');
    fs.symlinkSync(outside,link,'junction');
    try {
      assert.throws(()=>ss.syncOneSession({...payload,artifactDirectoryPath:source},{skipAutoPrune:true},ctx),/联接/);
      assert.equal(fs.readFileSync(join(outside,'data'),'utf8'),'本地');
    }finally {fs.unlinkSync(link);}
    mkdir(join(ctx.sourceSessionsRoot,'keep'));
    const archive=join(home,'conversations_archive');
    write(join(archive,'target.db'),'file');
    const check=()=>ss.pruneClientDeletedSessions('',ctx);
    check();fs.renameSync(archive,join(dir,'unavailable'));
    assert.equal(check().pending,0);assert.equal(check().archivedDeleted.length,0);assert(exists(d));
  }
  {
    const {B,codex}=setup(),file=join(codex,'config.toml');
    write(join(B,'mcp/servers.json'),{mcpServers:{local:{command:'public'}}});
    for (const heading of ['[mcp_servers . local]','[ mcp_servers.local ]','["mcp_servers"."local"]']) {
      const initial=heading+'\ncommand = "private"\n';write(file,initial);
      const args=['--target','codex'];
      assert(call(template('plugins'),[...args,'--dry-run']).targets.codex.mcp.conflict);
      call(template('plugins'),[...args,'--hook']);assert.equal(fs.readFileSync(file,'utf8'),initial);
    }
  }
  console.log('通过：损坏条目、保留期异常、附件联接、客户端归档目录消失与专有 MCP 合法格式');
}

function v355RegressionTests() {
  const {DatabaseSync}=require('node:sqlite');
  // 1. 项目归档 1ms 时间倒挂兼容与新归档无倒挂
  {
    const {root,run}=setup();
    const archDir=join(root,'_archive/deleted-projects');
    const past=Date.now()-8*86400000;
    const stampIso=new Date(past+5).toISOString().replace(/[:.]/g,'-');
    const skewed=join(archDir,stampIso+'_毫秒倒挂项目');
    write(join(skewed,'.deleted-project-meta.json'),{
      projectName:'毫秒倒挂项目',originalPath:join(root,'毫秒倒挂项目'),deletedByAgent:'antigravity',
      policy:'any-agent-archive',deletedDetectedAt:new Date(past).toISOString(),
      retentionDays:7,purgeAfter:new Date(past+7*86400000).toISOString()
    });
    run();
    assert(!exists(skewed),'1ms 时间倒挂的过期项目应被正常清理');
  }
  // 2. 新版 Codex 已迁移 local-projects 至双 SQLite：不因旧 JSON 缺少新项目报假 disagreement
  {
    const {root,codex,gs,cl,run,reg,a,advance,cli}=setup();
    for(let i=4;i<=8;i++)write(join(root,'p'+i,'data'),'样本');
    run();
    const all=read(gs)['local-projects'],id=Object.keys(all).find(k=>all[k].rootPaths[0]===a);
    const main=join(codex,'state_5.sqlite'),side=join(codex,'.codex-global-state.sqlite');
    const db=new DatabaseSync(main),sb=new DatabaseSync(side);
    db.exec('CREATE TABLE projects(id TEXT PRIMARY KEY,name TEXT); CREATE TABLE project_roots(project_id TEXT,position INTEGER,path TEXT)');
    for(const [k,v] of Object.entries(all)){
      db.prepare('INSERT INTO projects VALUES (?,?)').run(k,v.name);
      db.prepare('INSERT INTO project_roots VALUES (?,?,?)').run(k,0,v.rootPaths[0]);
    }
    sb.exec('CREATE TABLE settings(scope TEXT,key TEXT,value TEXT)');
    sb.prepare('INSERT INTO settings VALUES (?,?,?)').run('user','local-projects',JSON.stringify(all));
    const partialJson={...all};delete partialJson[id];
    write(gs,{'electron-completed-local-data-migration-ids':['2026-07-13-local-projects'],'local-projects':partialJson});
    run();
    const status=cli('--status');
    assert.equal(status.perAgent.codex.legacyJsonMigrated,true);
    assert.deepEqual(status.perAgent.codex.disagreement,[]);
    // main 与 sidebar 若分歧仍保护；双 SQLite 同时移除时（即便旧 json 仍有）应能正常归档
    db.prepare('DELETE FROM project_roots WHERE project_id=?').run(id);
    const sideRemoved={...all};delete sideRemoved[id];
    const stMid=cli('--status');
    assert.deepEqual(stMid.perAgent.codex.disagreement,['甲']);
    sb.prepare('UPDATE settings SET value=?').run(JSON.stringify(sideRemoved));
    db.close();sb.close();
    write(gs,{'electron-completed-local-data-migration-ids':['2026-07-13-local-projects'],'local-projects':all});
    run();
    assert.equal(Object.keys(read(reg).projects['甲'].pending).length,1);
    assert.equal(advance().archivedProjects.length,1);
    assert(!exists(a) && !read(cl).projects[a]);
  }
  // 3. Codex 标题优先 session_index.jsonl、剥离 Files mentioned 前缀、scratch 过滤与 EBUSY 容错、--sync-id 补归档
  {
    const {a,dir,codex,ss,sample}=setup();
    const ctx=ss.buildRuntimeContext('codex');
    assert.equal(
      ss.cleanPromptForSessionName('# Files mentioned by the user:\n\n## foo.png: C:/Users/Example/foo.png\n\nDistinguish instructions.\n\n## My request:\n排查串口波形异常'),
      '排查串口波形异常'
    );
    const id='00000000-0000-4000-8000-000000000002';
    const rollout=join(ctx.sourceSessionsRoot,'2026/12/30/rollout-2026-12-30T10-00-00-'+id+'.jsonl');
    const raw=fs.readFileSync(sample('codex',id,a),'utf8');
    write(rollout,raw);
    const db=new DatabaseSync(join(codex,'state_5.sqlite'));
    db.exec('CREATE TABLE IF NOT EXISTS threads(id TEXT PRIMARY KEY,rollout_path TEXT,cwd TEXT,title TEXT,first_user_message TEXT)');
    db.prepare('INSERT INTO threads VALUES (?,?,?,?,?)').run(
      id,rollout,a,'# Files mentioned by the user:\n\n## a.png: C:/Users/Example/a.png\n\n## My request:\n长原文标题',''
    );
    db.close();
    write(join(codex,'session_index.jsonl'),
      JSON.stringify({id,thread_name:'旧名'})+'\n'+JSON.stringify({id,thread_name:'中文短标题优先'})+'\n');
    const res=call(template('session'),['--agent','codex','--sync-id',id]);
    assert.equal(path.basename(res.sessionDir),'中文短标题优先');
    assert.equal(read(join(res.sessionDir,'context/元数据.json')).title,'中文短标题优先');
    // Antigravity scratch 跳过 .zip 和 .venv，且单文件 EBUSY 不中断核心归档
    const agCtx=ss.buildRuntimeContext('antigravity');
    const srcBrain=join(dir,'brain-ebusy');
    write(join(srcBrain,'.system_generated/logs/transcript.jsonl'),fs.readFileSync(sample('antigravity','ag-scratch-1',a),'utf8'));
    write(join(srcBrain,'scratch/updates/pkg.zip'),'zip-data');
    write(join(srcBrain,'scratch/.venv/bin/py'),'venv-data');
    write(join(srcBrain,'scratch/busy.txt'),'locked-data');
    write(join(srcBrain,'scratch/note.txt'),'keep-me');
    const origCopy=fs.copyFileSync;
    fs.copyFileSync=(s,d,...rest)=>{
      if(String(s).endsWith('busy.txt')) throw Object.assign(Error('EBUSY'),{code:'EBUSY'});
      return origCopy.call(fs,s,d,...rest);
    };
    let agRes;
    try {
      agRes=ss.syncOneSession({conversationId:'ag-scratch-1',workspacePaths:[a],artifactDirectoryPath:srcBrain,title:'过滤测试'},{skipAutoPrune:true},agCtx);
    } finally { fs.copyFileSync=origCopy; }
    assert(exists(join(agRes.sessionDir,'context/对话记录.md')));
    assert(exists(join(agRes.sessionDir,'temp/scratch/note.txt')));
    assert(!exists(join(agRes.sessionDir,'temp/scratch/busy.txt')));
    assert(!exists(join(agRes.sessionDir,'temp/scratch/updates/pkg.zip')));
    assert(!exists(join(agRes.sessionDir,'temp/scratch/.venv/bin/py')));
  }
  // 4. plugins 快速指纹复用、保留最近 3 代可回滚视图并清理更老视图、--doctor 视图实体校验、缺失自愈回滚与 --hook 抢锁静默退让
  {
    const {B,P,tools,ss,dir,a,sample}=setup();
    write(join(B,'mcp/servers.json'),{mcpServers:{}});
    write(join(B,'skill/alpha/SKILL.md'),'alpha-v1');
    write(join(B,'skill/beta/SKILL.md'),'beta-v1');
    write(join(B,'_tools/distribution.json'),{antigravity:{skills:['beta']}});
    const views=[],batches=[];
    for(let v=1;v<=5;v++){
      write(join(B,'skill/alpha/SKILL.md'),'alpha-v'+v);
      const r=call(template('plugins'),['--target','antigravity']);
      const st=read(join(B,'_tools/managed-state.json')).antigravity;
      views.push(st.manifestSource);
      if(r.antigravity.batch) batches.push(r.antigravity.batch);
    }
    // v5 为当前视图，v4/v3/v2 被最近 3 个回滚批次引用应保留，最老的 v1 应自动回收
    assert(!exists(views[0]),'超过回滚保留窗口的最老 filtered-skills 视图应自动回收');
    assert(exists(views[1]) && exists(views[2]) && exists(views[3]) && exists(views[4]),'当前及最近 3 个回滚批次视图应保留');
    // 手动移除当前视图时 --doctor 必须检出异常；模拟回滚目标视图缺失时 --rollback --apply 自动重建恢复健康
    fs.rmSync(views[3],{recursive:true,force:true});
    fs.rmSync(views[4],{recursive:true,force:true});
    const brokenDoc=cp.spawnSync(process.execPath,[template('plugins'),'--doctor'],{cwd:dir,encoding:'utf8',windowsHide:true});
    assert.equal(brokenDoc.status,1,'挂载视图目录缺失时 --doctor 应返回非 0');
    const latestBatch=batches[batches.length-1];
    const rb=call(template('plugins'),['--rollback',latestBatch,'--apply']);
    assert.equal(rb.applied,true);
    assert(exists(views[3]),'回滚时缺失的 filtered-skills 历史视图应自动重建');
    const healedDoc=call(template('plugins'),['--doctor']);
    assert.equal(healedDoc.healthy,true);
    // 模拟锁被活进程占用时 plugins --hook 静默退让不写 sync-error.log
    const lockFile=join(B,'_tools/plugin-sync.lock');
    write(lockFile,{pid:process.pid,token:'busy',time:Date.now()});
    const proc=cp.spawnSync(process.execPath,[template('plugins'),'--target','antigravity','--hook'],{
      cwd:dir,encoding:'utf8',windowsHide:true,env:{...process.env,AWO_LOCK_WAIT_MS:'80'}
    });
    fs.unlinkSync(lockFile);
    assert.equal(proc.status,0);
    assert(!exists(join(B,'_tools/sync-error.log')),'插件 Hook 并发锁超时不应污染 sync-error.log');
    // Stop Hook 主归档遇 session-sync.lock 超时不能静默吞掉，必须写 sync-error.log 留痕
    const sessLock=join(tools,'session-sync.lock');
    write(sessLock,{pid:process.pid,token:'busy',time:Date.now()});
    const stopFile=sample('codex','stop-lock-test',a);
    const stopProc=cp.spawnSync(process.execPath,[template('session'),'--agent','codex'],{
      cwd:dir,input:JSON.stringify({session_id:'stop-lock-test',cwd:a,transcript_path:stopFile}),
      encoding:'utf8',windowsHide:true,env:{...process.env,AWO_LOCK_WAIT_MS:'80'}
    });
    fs.unlinkSync(sessLock);
    assert.equal(stopProc.status,0);
    assert(exists(join(tools,'sync-error.log')) && fs.readFileSync(join(tools,'sync-error.log'),'utf8').includes('HOOK_MAIN'),
      'Stop 主归档锁超时必须在 sync-error.log 留痕');
  }
  // 5. awo --doctor 识别 Codex 旧格式 原始记录.jsonl.zst 不误报 incompleteTranscripts
  {
    const {root,B,tools,cfg,a}=setup();
    for(const key of ['plugins','session','projects'])
      write(join(key==='plugins'?join(B,'_tools'):tools,'sync-'+key+'.cjs'),fs.readFileSync(template(key),'utf8'));
    for(const key of ['awo','migrate-v2-to-v3'])
      write(join(tools,key+'.cjs'),fs.readFileSync(join(base,'templates',key+'.cjs'),'utf8'));
    fs.cpSync(join(base,'fixtures'),join(root,'fixtures'),{recursive:true});
    write(join(B,'mcp/servers.json'),{mcpServers:{}});
    write(cfg,{...read(cfg),enabledAgents:['codex']});
    const legacyDir=join(a,'旧格式会话');
    write(join(legacyDir,'context/元数据.json'),{agent:'Codex',agentKey:'codex',conversationId:'legacy-zst'});
    write(join(legacyDir,'context/原始记录.jsonl.zst'),'compressed-content');
    write(join(tools,'session-map/codex.json'),{'legacy-zst':legacyDir});
    const doc=call(join(tools,'awo.cjs'),['--doctor']);
    assert.equal(doc.agents.codex.incompleteTranscripts,0);
  }
  console.log('通过：v3.5.5 毫秒倒挂清理、新版 Codex 双 SQLite 适配、标题优先与清洗、scratch 过滤、插件视图清理、Hook 锁退让与旧格式体检');
}

projectTests();sessionTests();pluginsTests();doctorTests();edgeTests();
sourceTests();logTests();historyProtectionTests();pluginFilesTests();v355RegressionTests();
