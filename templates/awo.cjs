#!/usr/bin/env node
'use strict';
// 只读查询与后台维护。手工交接基准和自动摘要分开保存。
const path = require('node:path');
const fs = require('node:fs');
const crypto = require('node:crypto');
const {spawnSync} = require('node:child_process');
const root = process.env.AWO_PROJECT_ROOT || path.join((path.basename(__dirname) === '_tools' ? path.resolve(__dirname, '../..') : path.join(require('node:os').homedir(), 'AgentHub')), 'Project');
const tools = path.join(root,'_tools');
const plugins = path.join(process.env.AI_AGENT_PLUGIN_ROOT || path.join((path.basename(__dirname) === '_tools' ? path.resolve(__dirname, '../..') : path.join(require('node:os').homedir(), 'AgentHub')), 'Plugin'),'_tools');
const json = f => JSON.parse(fs.readFileSync(f,'utf8').replace(/^\uFEFF/,''));
const config = json(path.join(tools,'awo-config.json'));
const projects = path.join(tools,'sync-projects.cjs');
const sessions = path.join(tools,'sync-session.cjs');
const hub = path.join(plugins,'sync-plugins.cjs');
const exists = f => fs.lstatSync(f,{throwIfNoEntry:false});
const sha = text => crypto.createHash('sha256').update(text).digest('hex');

// 体检专用。只查映射涉及的目录和相应归档，不读取对话正文，不修复或删除记录。
function inspectMappings(agent,map) {
  const api = require(sessions);
  const ctx = api.buildRuntimeContext(agent);
  const result = {active:0,archived:0,missing:0,unknownOwner:0,conflict:0,pending:0,held:0};
  const folder = path.join(root,'_archive','deleted-projects');
  let archives;
  const matches = (dir,id) => {
    const context = path.join(dir,'context'), meta = path.join(context,'元数据.json');
    if (!exists(dir)?.isDirectory() || !exists(context)?.isDirectory() || !exists(meta)?.isFile()) return false;
    const m = json(meta);
    return (m.conversationId || m.id || m.threadId) === id ? m : false;
  };
  function archived(parent,leaf,id) {
    if (!exists(path.dirname(folder))?.isDirectory() || !exists(folder)?.isDirectory()) return false;
    archives ||= fs.readdirSync(folder,{withFileTypes:true}).filter(e=>e.isDirectory());
    for (const item of archives) {
      if (!item.name.endsWith('_'+path.basename(parent))) continue;
      const dir=path.join(folder,item.name), marker=path.join(dir,'.deleted-project-meta.json');
      if (!exists(marker)?.isFile() || json(marker).originalPath !== parent) continue;
      const m = matches(path.join(dir,leaf),id);
      if (m && api.doesMetadataBelongToAgent(m,ctx)) return true;
    }
    return false;
  }
  for (const [id,file] of Object.entries(map)) {
    try {
      if (api.validSessionTarget(file,id,ctx)) { result.active++; continue; }
      const parent=path.dirname(file), bucket=path.basename(parent);
      if (path.dirname(parent)!==root || (bucket!==ctx.bucketDirName && !api.isSharedProjectDirName(bucket,ctx)) ||
          exists(parent)?.isSymbolicLink()) { result.conflict++; continue; }
      if (!exists(file)) {
        if (archived(parent,path.basename(file),id)) result.archived++;
        else result.missing++;
        continue;
      }
      const m = matches(file,id);
      if (m && !m.agent && !m.agentKey) result.unknownOwner++;
      else result.conflict++;
    } catch (_) {result.conflict++;}
  }
  const file=path.join(tools,'session-checks',agent+'.json');
  if (exists(path.dirname(file))?.isDirectory() && exists(file)?.isFile()) {
    const state=json(file);
    result.held=state.held || 0;
    result.pending=Object.values(state.checks || {}).filter(v=>v.since).length;
  }
  return result;
}

function doctor() {
  const issues = [], warnings = [], agents = {};
  const maintenanceLog=path.join(cache,'last-run.json');
  if(exists(maintenanceLog)?.isFile()&&json(maintenanceLog).errors?.length)warnings.push('上次维护存在未完成项');
  function run(file,args,label) {
    const r = spawnSync(process.execPath,[file,...args],{encoding:'utf8',timeout:20000,maxBuffer:16777216,windowsHide:true});
    if (r.status !== 0) issues.push(label);
    try { return JSON.parse(r.stdout); }
    catch (_) { if (r.status === 0) issues.push(label); return {}; }
  }
  const status = run(projects,['--status'],'项目状态异常');
  const self = run(sessions,['--self-test'],'会话自检失败');
  const links = run(path.join(tools,'migrate-v2-to-v3.cjs'),['--doctor'],'历史联接异常');
  const plugin = run(hub,['--doctor'],'插件体检异常');
  const plan = run(hub,['--target','enabled','--dry-run'],'插件预览失败');
  const recordedLogs=Object.entries(plugin.checks?.errorLogs||{}).filter(([,info])=>info?.status==='recorded')
    .map(([kind,info])=>({kind,lastWrite:info.lastWrite}));
  if (recordedLogs.length) warnings.push('保留历史错误日志，最后写入 '+recordedLogs.map(x=>x.lastWrite).sort().at(-1));
  const pending = status.pending?.length;
  const historyResult=run(hub,['--history'],'批次历史不可读');
  if(Array.isArray(historyResult)&&historyResult.some(b=>b.status==='needs-review'||(b.status==='pending'&&Date.now()-Date.parse(b.at)>300000)))
    issues.push('存在未完成的同步批次，保留现场待复核');
  const removals = status.removals || [];
  if (removals.length) warnings.push('有项目入口待客户端空闲后重试移除');
  if (pending) warnings.push('有项目等待移除复核');
  if (status.pending?.some(x=>Object.values(x.missingSince).some(v=>v.review)))
    warnings.push('单端同时缺失多个项目或旧清单证据不足，已暂停自动归档，请核对后重新打开或明确归档');
  const states = [path.join(tools,'project-registry.json'),path.join(plugins,'managed-state.json')];
  for (const agent of config.enabledAgents) {
    if (!/^[a-z0-9_-]+$/.test(agent)) throw Error('客户端名无效');
    const map = path.join(tools,'session-map',agent+'.json');
    states.push(map);
    const bin = run(sessions,['--agent',agent,'--bin'],agent+' 回收站不可读');
    const snap = status.perAgent?.[agent];
    const mcp = plan.targets?.[agent]?.mcp;
    agents[agent] = {projects:snap?.registeredSharedProjects?.length ?? null,
      reliable:snap?.reliable ?? null, sessionsMapped:null, archived:bin.items?.length,
      legacy:bin.legacy?.length, invalid:bin.invalid?.length, mcp:mcp?.status || '未检测到分发目标'};
    if (snap?.sourceCounts) {
      agents[agent].sourceCounts=snap.sourceCounts;
      agents[agent].disagreement=snap.disagreement;
      agents[agent].missingSources=snap.missingSources;
      if (snap.disagreement?.length) warnings.push('Codex 项目清单不一致，保留项目，详见 disagreement');
      if (snap.missingSources?.length) issues.push('Codex 已登记的项目来源暂时不可用');
    }
    if (bin.legacy?.length) warnings.push(agent+' 旧版归档已保留，需人工核对');
    if(plan.targets?.[agent]?.blocked&&!mcp?.conflict)issues.push(agent+' 同步预检受阻');
    if (plan.targets?.[agent]?.paused) warnings.push(agent+' 公共分发已暂停');
    else if (!snap || !mcp) warnings.push(agent+' 部分能力未检测到');
    if (snap?.reliable === false || bin.invalid?.length || mcp?.conflict) issues.push(agent+' 存在异常，请查看分项');
    if (fs.existsSync(map)) {
      try {
        const entries = json(map);
        agents[agent].sessionsMapped = Object.keys(entries).length;
        const detail = agents[agent].mappingHealth = inspectMappings(agent,entries);
        if (agent==='codex') {
          const api=require(sessions),ctx=api.buildRuntimeContext(agent);
          const rawCandidates=['transcript.jsonl','原始记录.jsonl','原始记录.jsonl.zst','原始记录.jsonl.gz','对话与上下文.jsonl.zst'];
          const incomplete=Object.entries(entries).filter(([id,dir])=>{
            if (!api.validSessionTarget(dir,id,ctx)) return false;
            return !rawCandidates.some(name=>{
              const raw=exists(path.join(dir,'context',name));
              return raw?.isFile() && raw.size > 0;
            });
          }).length;
          agents[agent].incompleteTranscripts=incomplete;
          if (incomplete) warnings.push('Codex 有 '+incomplete+' 个有效目录缺少非空原始日志副本');
        }
        if (detail.missing || detail.conflict) issues.push(agent+' 会话目录缺失 '+detail.missing+' 条，归属或路径冲突 '+detail.conflict+' 条');
        if (detail.archived) warnings.push(agent+' 随整项目归档 '+detail.archived+' 条，保留原映射');
        if (detail.unknownOwner) warnings.push(agent+' 旧会话归属待核实 '+detail.unknownOwner+' 条');
        if (detail.held || detail.pending) warnings.push(agent+' 已保护 '+detail.held+' 条，待复核 '+detail.pending+' 条');
      } catch (_) { issues.push(agent+' 会话映射核验失败'); }
    }
  }
  let backups = 0;
  for (const file of states) {
    for (const f of [file,file+'.bak']) {
      if (!exists(f)) {
        if (f === file && exists(file+'.bak')) issues.push(path.basename(file)+' 主文件缺失');
        continue;
      }
      try {
        const v = json(f);
        if (!v || typeof v !== 'object' || Array.isArray(v)) throw Error();
        if (f !== file) backups++;
      } catch (_) { issues.push(path.basename(f)+' 内容异常'); }
    }
  }
  const locks = [];
  for (const f of [path.join(tools,'project-sync.lock'),path.join(tools,'session-sync.lock'),path.join(plugins,'plugin-sync.lock')]) {
    if (exists(f+'.reap')) warnings.push(path.basename(f)+' 存在回收标记');
    if (!exists(f)) continue;
    try {
      const {pid} = json(f);
      if (!Number.isSafeInteger(pid) || pid < 1) throw Error();
      process.kill(pid,0);
      locks.push(path.basename(f));
    } catch (_) { if (exists(f)) warnings.push(path.basename(f)+' 持有者待核查'); }
  }
  return {healthy:!issues.length,backgroundMaintenance:config.backgroundMaintenance === true,
    issues,warnings,recordedLogs,agents,pending,removals,backups,locks,
    projects:status.diskSharedProjects?.length,sessionTest:self.ok,links:links.count,
    pluginIssues:plugin.issues?.length,pluginWarnings:plugin.warnings?.length};
}

function fileHash(file) {
  const h = crypto.createHash('sha256');
  const fd = fs.openSync(file,'r');
  try {
    const buf = Buffer.allocUnsafe(131072);
    let n;
    while ((n=fs.readSync(fd,buf,0,buf.length,null))) h.update(buf.subarray(0,n));
    return h.digest('hex');
  } finally { fs.closeSync(fd); }
}
function changes(name, capture, auto=false) {
  if (!name || /[\\/:]|^\.|[. ]$/.test(name) ||
      [...config.reservedDirs,...Object.values(config.agentBuckets)].some(n=>n.toLowerCase()===name.toLowerCase()))
    throw Error('请指定顶层共享项目名');
  const project = path.join(root,name);
  if (!exists(project)?.isDirectory()) throw Error('项目不存在或不是实体目录');
  const folder = path.join(tools,'handoff');
  if (exists(folder) && !exists(folder).isDirectory()) throw Error('交接目录异常');
  const target = path.join(folder,sha(name.toLowerCase())+(auto?'.auto':'')+'.json');
  const files = Object.create(null), git = Object.create(null);
  const ignore = new Set(['.git','.xil','node_modules','.venv','__pycache__','dist','build','temp','_archive','_tools','.cache']);
  function visit(dir,rel) {
    const marker = exists(path.join(dir,'.git'));
    if (marker && !marker.isSymbolicLink()) {
      const head = spawnSync('git',['-C',dir,'rev-parse','--verify','HEAD'],{encoding:'utf8',windowsHide:true,timeout:5000});
      git[rel || '.'] = head.status === 0 ? head.stdout.trim() : '无可读提交';
    }
    for (const e of fs.readdirSync(dir,{withFileTypes:true})) {
      const n = e.name, full = path.join(dir,n), key = rel ? rel+'/'+n : n;
      if (e.isSymbolicLink() || ignore.has(n.toLowerCase()) || /\.(runs|cache|sim|gen|ip_user_files)$/i.test(n)) continue;
      if (!rel && ['项目说明.md','协作日志.md','项目索引.json','项目索引.json.bak'].includes(n)) continue;
      if (e.isDirectory()) {
        if (!rel && exists(path.join(full,'context'))?.isDirectory() &&
            exists(path.join(full,'context','元数据.json'))?.isFile()) continue;
        visit(full,key);
      } else if (e.isFile() && !/^\.env($|\.)|\.((log|jou|pyc|aux|wdb|dcp|o|obj|tmp))$/i.test(n))
        files[key] = fileHash(full);
    }
  }
  visit(project,'');
  const related=path.join(tools,'related-sources.json');
  const rules=exists(related)?json(related):{};
  if(Object.hasOwn(rules,name)){
    for(const [alias,dir] of Object.entries(rules[name])){
      if(!safe(alias)||!path.isAbsolute(dir)||!exists(dir)?.isDirectory())throw Error('关联源码路径异常');
      for(let d=dir;d!==path.dirname(d);d=path.dirname(d))if(exists(d)?.isSymbolicLink())throw Error('关联路径存在联接');
      visit(dir,'@'+alias);
    }
  }
  const old = exists(target) ? json(target) : null;
  if (old && (!old.files || old.name !== name)) throw Error('交接基准无效');
  const diff = old ? {
    added:Object.keys(files).filter(k=>!Object.hasOwn(old.files,k)),
    removed:Object.keys(old.files).filter(k=>!Object.hasOwn(files,k)),
    changed:Object.keys(files).filter(k=>Object.hasOwn(old.files,k) && old.files[k] !== files[k]),
    gitChanged:JSON.stringify(old.git) !== JSON.stringify(git)
  } : null;
  const result = {name,baseline:old?.at || null,tracked:Object.keys(files).length,diff,captured:capture};
  if (capture) {
    fs.mkdirSync(folder,{recursive:true});
    const temp = target+'.'+crypto.randomUUID();
    fs.writeFileSync(temp,JSON.stringify({name,at:new Date().toISOString(),files,git}),{flag:'wx'});
    fs.renameSync(temp,target);
  }
  return result;
}

// 自动维护只生成本机索引、摘要和新版本快照，不触发客户端配置同步。
const home=process.env.AWO_TEST_HOME||require('node:os').homedir();
const cache=path.join(tools,'maintenance');
const versions=path.join(home,'.awo-versions');
const catalog=path.join(cache,'skills-lock.json');
const pluginRoot=path.dirname(plugins);
const zip=require('node:zlib');
const now=()=>new Date().toISOString();
const safe=n=>typeof n==='string'&&!!n&&!/[\\/:*?"<>|\x00-\x1f]|[. ]$/.test(n);
const list=d=>exists(d)?.isDirectory()?fs.readdirSync(d,{withFileTypes:true}):[];
function save(file,v) {
  const parent=path.dirname(file);
  if(exists(parent)&&!exists(parent).isDirectory())throw Error('索引目录异常');
  fs.mkdirSync(parent,{recursive:true,mode:0o700});
  const tmp=file+'.'+crypto.randomUUID();
  fs.writeFileSync(tmp,JSON.stringify(v),{flag:'wx',mode:0o600});
  fs.renameSync(tmp,file);
}
function directories(d) {
  return list(d).filter(e=>e.isDirectory()&&!/^[._]/.test(e.name)).map(e=>e.name).sort();
}
function sessionIndex() {
  const rows=[];
  for(const parent of directories(root)){
    if(config.reservedDirs.includes(parent))continue;
    const dir=path.join(root,parent);
    for(const name of directories(dir)){
      const c=path.join(dir,name,'context'),meta=path.join(c,'元数据.json');
      if(!exists(c)?.isDirectory()||!exists(meta)?.isFile())continue;
      try {
        const m=json(meta);
        if(!m.conversationId)continue;
        rows.push({parent,name,agent:m.agentKey||m.agent||(m.brainDir?'antigravity':'未知'),at:exists(meta).mtimeMs});
      }catch(_){}
    }
  }
  return rows.sort((a,b)=>b.at-a.at);
}
function search(q) {
  if(!q?.trim())throw Error('请输入搜索词');
  const keyword=q.trim().toLowerCase(),results=[];
  // 即时刷新路径，防止已删除或已移走的对话仍出现在结果中。
  for(const row of sessionIndex()){
    const dir=path.join(root,row.parent,row.name),file=path.join(dir,'context','对话记录.md');
    let snippet='',match=(row.name+' '+row.parent).toLowerCase().includes(keyword);
    if(exists(file)?.isFile()){
      const text=fs.readFileSync(file,'utf8'),i=text.toLowerCase().indexOf(keyword);
      if(i>=0){
        match=true;
        const line=text.slice(text.lastIndexOf('\n',i)+1,text.indexOf('\n',i)<0?text.length:text.indexOf('\n',i));
        const pos=line.toLowerCase().indexOf(keyword);
        snippet=/token|secret|password|api[_ -]?key|bearer|密钥|密码|sk-[\w-]{12}/i.test(line)?'含敏感字段，已隐藏':line.slice(Math.max(0,pos-45),pos+keyword.length+55).trim();
      }
    }
    if(match)results.push({...row,at:new Date(row.at).toISOString(),snippet,dir,output:path.join(dir,'output')});
  }
  return {total:results.length,results};
}
function skillVersion(dir){
  const files=[];
  function scan(d,rel){
    for(const e of list(d).sort((a,b)=>a.name<b.name?-1:a.name>b.name?1:0)){
      const n=e.name;
      if(e.isSymbolicLink()||['.git','node_modules','.venv','__pycache__','.cache'].includes(n)||
         /^\.env($|\.)|\.pem$|\.key$|^credentials\.json$/i.test(n))continue;
      const p=path.join(d,n),key=rel?rel+'/'+n:n;
      if(e.isDirectory())scan(p,key);
      else if(e.isFile())files.push([key,fs.readFileSync(p,'base64')]);
    }
  }
  scan(dir,'');
  const bytes=JSON.stringify(files),hash=sha(bytes);
  const readme=fs.readFileSync(path.join(dir,'SKILL.md'),'utf8');
  let version=readme.match(/^version:\s*['"]?([\w.-]+)/m)?.[1]||readme.match(/^# .*? v(\d+\.\d+(?:\.\d+)?)/m)?.[1]||null;
  let commit=null,source='local';
  if(exists(path.join(dir,'.git'))?.isDirectory()){
    const git=(...args)=>spawnSync('git',['-C',dir,...args],{encoding:'utf8',windowsHide:true,timeout:3000}).stdout?.trim()||'';
    const head=git('rev-parse','HEAD');
    if(/^[a-f0-9]{40,64}$/.test(head))commit=head;
    const origin=git('config','--get','remote.origin.url').match(/github\.com[:/]([\w.-]+\/[\w.-]+)$/i);
    if(origin)source='github.com/'+origin[1].replace(/\.git$/,'');
  }
  return {hash,version,commit,source,bytes,count:files.length};
}
function assets(record=false){
  const db=exists(catalog)?json(catalog):{skills:{}};
  if(!db.skills||typeof db.skills!=='object'||Array.isArray(db.skills))throw Error('版本索引异常');
  const stateFile=path.join(plugins,'managed-state.json');
  const managed=exists(stateFile)?json(stateFile):{};
  const {TARGETS}=require(hub);
  const all=[];
  const seen=new Map();
  const add=(kind,name,extra={})=>{
    const clients={},issues=[];
    for(const k of config.enabledAgents){
      const t=TARGETS[k];
      if(!t||!exists(t.detectDir)){clients[k]='未检测';continue;}
      if(kind==='plugins'&&!t.pluginsDir){clients[k]='不支持';continue;}
      const owned=managed[k]?.[kind]?.includes(name);
      clients[k]=owned?'托管':'未托管';
      if(kind==='mcp')continue;
      const manifest=kind==='skills'&&t.skillsManifestFile;
      const dir=manifest?(managed[k]?.manifestSource||path.join(pluginRoot,'skill')):kind==='skills'?t.skillsDir:t.pluginsDir;
      const p=path.join(dir,name),st=exists(p);
      if(owned&&!fs.existsSync(p))issues.push(k+' 路径失效');
      if(!manifest && st?.isSymbolicLink() && fs.existsSync(p)){
        const src=path.join(pluginRoot,kind==='skills'?'skill':'plugin',name);
        if(fs.realpathSync(p).toLowerCase()!==fs.realpathSync(src).toLowerCase())issues.push(k+' 联接目标不同');
      }else if(!manifest&&st&&!owned)issues.push(k+' 同名实体');
    }
    const row={kind,name,clients,issues,...extra};all.push(row);return row;
  };
  const base=path.join(pluginRoot,'skill');
  if(!exists(base)?.isDirectory())throw Error('公共 Skill 目录不可用');
  for(const name of directories(base)){
    const dir=path.join(base,name);
    if(!exists(path.join(dir,'SKILL.md'))?.isFile())continue;
    const {bytes,...meta}=skillVersion(dir);
    const old=Object.hasOwn(db.skills,name)?db.skills[name]:null;
    const status=!old?'new':meta.hash===old.locked?'aligned':'modified';
    const row=add('skills',name,{...meta,status,locked:old?.locked||null,versions:old?.versions?.length||0});
    if(seen.has(meta.hash))row.issues.push('内容重复 '+seen.get(meta.hash));else seen.set(meta.hash,name);
    if(record){
      if(exists(versions)&&!exists(versions).isDirectory())throw Error('版本目录异常');
      fs.mkdirSync(versions,{recursive:true,mode:0o700});
      const file=path.join(versions,meta.hash+'.gz');
      if(!exists(file)){
        const temp=file+'.'+crypto.randomUUID();
        fs.writeFileSync(temp,zip.gzipSync(bytes,{level:1}),{flag:'wx',mode:0o600});
        fs.renameSync(temp,file);
      }else if(!exists(file).isFile()||sha(zip.gunzipSync(fs.readFileSync(file)))!==meta.hash)throw Error('版本备份损坏');
      const entry=old||{locked:meta.hash,firstSeen:now(),versions:[]};
      if(!entry.versions.some(v=>v.hash===meta.hash))entry.versions.push({...meta,at:now()});
      if(entry.current!==meta.hash)entry.changedAt=now();
      entry.current=meta.hash;
      Object.defineProperty(db.skills,name,{value:entry,enumerable:true,writable:true,configurable:true});
    }
  }
  for(const name of directories(path.join(pluginRoot,'plugin')))add('plugins',name);
  const servers=path.join(pluginRoot,'mcp','servers.json');
  if(exists(servers))for(const n of Object.keys(json(servers).mcpServers||{}))add('mcp',n);
  if(record)save(catalog,db);
  const removed=Object.keys(db.skills).filter(n=>!all.some(r=>r.kind==='skills'&&r.name===n));
  return {assets:all,removed};
}
function versionCopy(name,hash,apply){
  if(!safe(name)||!exists(catalog))throw Error('版本不存在');
  const db=json(catalog);
  if(!Object.hasOwn(db.skills,name))throw Error('未收录');
  const entry=db.skills[name];
  if(!hash)return entry;
  if(!/^[a-f0-9]{64}$/.test(hash)||!entry.versions.some(v=>v.hash===hash))throw Error('版本号无效');
  const bytes=zip.gunzipSync(fs.readFileSync(path.join(versions,hash+'.gz')));
  if(sha(bytes)!==hash)throw Error('快照校验失败');
  const files=JSON.parse(bytes);
  const dest=path.join(versions,'restore-'+crypto.randomUUID(),name);
  if(apply){
    if(!exists(versions)?.isDirectory())throw Error('快照目录异常');
    for(const [rel,data] of files){
      if(!rel.split('/').every(safe))throw Error('快照路径异常');
      const p=path.join(dest,rel);
      fs.mkdirSync(path.dirname(p),{recursive:true});
      fs.writeFileSync(p,Buffer.from(data,'base64'),{flag:'wx'});
    }
    if(skillVersion(dest).hash!==hash)throw Error('还原校验失败');
  }
  return {name,hash,count:files.length,applied:apply,copy:apply?dest:null};
}
function history(){
  const events=path.join(tools,'operations.jsonl');
  const rows=exists(events)?fs.readFileSync(events,'utf8').split('\n').filter(Boolean).map(l=>JSON.parse(l)):[];
  const r=spawnSync(process.execPath,[hub,'--history'],{encoding:'utf8',windowsHide:true});
  if(r.status!==0)throw Error('批次记录读取失败');
  return rows.concat(JSON.parse(r.stdout)).sort((a,b)=>b.at.localeCompare(a.at));
}
function maintain(name,force){
  const {withFileLock}=require(sessions);
  return withFileLock(path.join(tools,'maintenance.lock'),()=>{
    const result={at:now(),errors:[]};
    const attempt=(k,fn)=>{try{fn();}catch(e){result.errors.push({task:k,code:e.code||'需核查'});}};
    attempt('会话索引',()=>{
      const rows=sessionIndex();save(path.join(cache,'sessions.json'),rows);result.sessions=rows.length;
    });
    if(name)attempt('交接',()=>{
      const hand=changes(name,true,true);
      result.tracked=hand.tracked;
      if(hand.diff&&(hand.diff.gitChanged||['added','changed','removed'].some(k=>hand.diff[k].length)))
        save(path.join(cache,'last-'+sha(name)+'.json'),{...hand,at:now()});
    });
    if(force||!exists(catalog)||Date.now()-exists(catalog).mtimeMs>3600000)attempt('资产',()=>{
      const a=assets(true);
      result.assets=a.assets.length;
      result.modified=a.assets.filter(x=>x.status==='modified').map(x=>x.name);
    });
    if(force||!exists(path.join(cache,'legacy.json'))||Date.now()-exists(path.join(cache,'legacy.json')).mtimeMs>86400000)
      attempt('旧档',()=>{
        const plans={};
        for(const k of config.enabledAgents){
          if(!safe(k)||!exists(path.join(root,'_archive','deleted',k))?.isDirectory())continue;
          const r=spawnSync(process.execPath,[sessions,'--agent',k,'--upgrade-legacy'],{encoding:'utf8',windowsHide:true});
          if(r.status!==0)throw Error('旧档检查失败');
          plans[k]=JSON.parse(r.stdout);
        }
        save(path.join(cache,'legacy.json'),plans);
        result.legacy=plans;
      });
    if(force||!exists(path.join(cache,'health.json'))||Date.now()-exists(path.join(cache,'health.json')).mtimeMs>86400000)
      attempt('体检',()=>{const d=doctor();save(path.join(cache,'health.json'),d);result.healthy=d.healthy;});
    save(path.join(cache,'last-run.json'),result);
    return result;
  });
}


const args=process.argv.slice(2);
const show=v=>console.log(JSON.stringify(v,null,2));
if(args[0]==='--search'&&args.length===2)show(search(args[1]));
else if(args[0]==='--assets'&&args.length===1)show(assets());
else if(args[0]==='--snapshot-skills'&&args.length===1){
  const {withFileLock}=require(sessions);
  const result=withFileLock(path.join(tools,'maintenance.lock'),()=>assets(true));
  show({recorded:result.assets.filter(row=>row.kind==='skills').length});
}
else if(args[0]==='--history'&&args.length===1)show(history());
else if(args[0]==='--versions'&&args.length===2)show(versionCopy(args[1]));
else if(args[0]==='--restore-version'&&(args.length===3||args.length===4&&args[3]==='--apply'))show(versionCopy(args[1],args[2],args.length===4));
else if(args[0]==='--last-changes'&&args.length===2){
  const file=path.join(cache,'last-'+sha(args[1])+'.json');
  show(exists(file)?json(file):{diff:null});
}
else if(['--maintain','--background'].includes(args[0])&&args.length<=2){
  if(args[0]==='--background' && config.backgroundMaintenance !== true) process.exit(0);
  const result=maintain(args[1],args[0]==='--maintain');
  if(args[0]==='--maintain')show(result);
  if(result.errors.length)process.exitCode=2;
}
else if (args.length === 1 && args[0] === '--doctor') {
  const result = doctor();
  console.log(JSON.stringify(result,null,2));
  if (!result.healthy) process.exitCode = 2;
} else if (args.length === 2 && ['--capture','--changes'].includes(args[0])) {
  console.log(JSON.stringify(changes(args[1],args[0]==='--capture'),null,2));
} else throw Error('用法：--doctor | --changes 项目名 | --capture 项目名 | --snapshot-skills | --maintain [项目名]');

