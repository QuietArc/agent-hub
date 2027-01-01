'use strict';
// 仅对本端的受管条目做快照，联接只记录目标，绝不遍历其内容。
const fs=require('node:fs'),path=require('node:path'),crypto=require('node:crypto');
const stat=p=>fs.lstatSync(p,{throwIfNoEntry:false});
const hash=x=>crypto.createHash('sha256').update(JSON.stringify(x)).digest('hex');
const safe=n=>typeof n==='string' && !!n && !/[\\/:*?"<>|\x00-\x1f]|[. ]$/.test(n);
function tree(p) {
  const s=stat(p);
  if (!s) return null;
  if (s.isSymbolicLink()) return {link:fs.readlinkSync(p)};
  if (s.isFile()) return {data:fs.readFileSync(p,'base64'),mode:s.mode&511};
  if (!s.isDirectory()) throw Error('不支持的文件类型');
  return {dir:fs.readdirSync(p).sort().map(n=>[n,tree(path.join(p,n))])};
}
function put(p,v) {
  if (!v) return;
  if (v.link) fs.symlinkSync(v.link,p,process.platform==='win32'?'junction':'dir');
  else if (v.dir) {
    fs.mkdirSync(p);
    for (const [n,item] of v.dir) {
      if (!safe(n)) throw Error('备份目录异常');
      put(path.join(p,n),item);
    }
  } else fs.writeFileSync(p,Buffer.from(v.data,'base64'),{flag:'wx',mode:v.mode});
}
function restore(p,before,expected) {
  const actual=hash(tree(p));
  if (actual===hash(before)) return;
  if (expected && actual!==expected) throw Error('同步后已发生变化');
  const tmp=p+'.awo-'+crypto.randomUUID();
  fs.mkdirSync(path.dirname(p),{recursive:true});
  put(tmp,before);
  const old=p+'.awo-previous-'+crypto.randomUUID();
  const had=!!stat(p);
  if (had) fs.renameSync(p,old);
  try { if (before) fs.renameSync(tmp,p); }
  catch(e) { if (had) fs.renameSync(old,p); throw e; }
  if (hash(tree(p))!==hash(before)) throw Error('还原校验失败');
  if (had) {
    if (stat(old).isSymbolicLink() || stat(old).isFile()) fs.unlinkSync(old);
    // 目录保留为旁路副本，避免递归删除用户文件。
    else {
      const stash=path.join(path.dirname(path.dirname(p)),'.awo-recovered');
      fs.mkdirSync(stash,{recursive:true});
      fs.renameSync(old,path.join(stash,path.basename(old)));
    }
  }
}
function checkParent(p) {
  for(let d=path.dirname(p);d!==path.dirname(d);d=path.dirname(d))
    if(stat(d)?.isSymbolicLink()) throw Error('目标父目录为联接');
}
function configPaths(t) {
  return [t.skillsManifestFile,t.mcpJsonFile,t.mcpTomlFile,...(t.dshPatchFiles||[])].filter(Boolean).flatMap(p=>[p,p+'.bak']);
}
function allowed(t,p) {
  checkParent(p);
  if (configPaths(t).includes(p)) return !stat(p)?.isSymbolicLink();
  return [t.skillsDir,t.pluginsDir,...t.legacySkillDirs].includes(path.dirname(p)) && safe(path.basename(p));
}
// 比较联接本身记录的完整目标，不跟随联接，也不按路径子串推断归属。
function exactLink(p,expected) {
  if (!stat(p)?.isSymbolicLink()) return false;
  const target = path.resolve(path.dirname(p),fs.readlinkSync(p));
  const key = x => process.platform==='win32' ? path.toNamespacedPath(path.resolve(x)).toLowerCase() : path.resolve(x);
  return key(target) === key(expected);
}
const fingerprint=f=>crypto.createHash('sha256').update(fs.readFileSync(f)).digest('hex');
function conflict(message) {
  const err=Error(message);
  err.review=message;
  throw err;
}
// 旧标记不含摘要时，只接纳内容仍和公共原件相同的普通文件。
function verifyShell(p,src,marker) {
  const mark=path.join(p,marker);
  if (!stat(mark)?.isFile()) conflict('插件托管标记异常');
  const meta=JSON.parse(fs.readFileSync(mark,'utf8'));
  if (meta.managedBy!=='sync-plugins.cjs' || meta.source!==src) conflict('插件来源不匹配');
  const safeSource=stat(src)?.isDirectory();
  for (const child of fs.readdirSync(p)) {
    if (child===marker) continue;
    const f=path.join(p,child),source=path.join(src,child),st=stat(f);
    if (st?.isSymbolicLink() && exactLink(f,source)) continue;
    if (st?.isFile()) {
      const actual=fingerprint(f);
      if (Object.hasOwn(meta.files||{},child) && meta.files[child]===actual) continue;
      if (!meta.files && safeSource && !child.startsWith('.') && stat(source)?.isFile() &&
          actual===fingerprint(source)) continue;
    }
    conflict('保留本机插件内容 '+path.basename(p)+'/'+child);
  }
}
function plan(t,prev,sel,clean,restoreBackup,uninstall,roots,marker,updateMcp,adopt) {
  const paths=new Set();
  for(const [idx,kind] of ['skills','plugins'].entries()){
    if(!uninstall && prev[kind]?.length && !stat(roots[idx])?.isDirectory())throw Error('公共来源目录不可用');
  }
  for (const p of configPaths(t)) if (updateMcp || (t.skillsManifestFile && p.startsWith(t.skillsManifestFile))) paths.add(p);
  for(const [dir,kind,names,source] of [[t.skillsDir,'skills',sel.sharedSkills,roots[0]],[t.pluginsDir,'plugins',sel.sharedPlugins,roots[1]]]) {
    if (!dir) continue;
    checkParent(path.join(dir,'entry'));
    if (stat(dir)?.isSymbolicLink()) throw Error('目标根为联接');
    const set=new Set([...(prev[kind]||[]),...names]);
    for(const n of set) {
      if(!safe(n)) throw Error('托管名称异常');
      const p=path.join(dir,n);
      const src = path.join(source,n);
      if (stat(p)?.isSymbolicLink() && !exactLink(p,src)) throw Error('同名联接指向专有目录');
      if (kind==='plugins' && t.skillsManifestFile && stat(p)?.isDirectory()) {
        const mark=path.join(p,marker);
        if (stat(mark)?.isSymbolicLink()) throw Error('托管标记异常');
        if (stat(mark)?.isFile()) verifyShell(p,src,marker);
      }
      if(kind==='skills' && t.skillsManifestFile && !stat(p)?.isSymbolicLink()) {
        if (!uninstall && names.includes(n) && stat(p)) conflict('保留本机同名 Skill '+n);
        continue;
      }
      if(stat(p) && !stat(p).isSymbolicLink() && !adopt &&
        !(kind==='plugins' && t.skillsManifestFile && stat(path.join(p,marker))?.isFile() &&
          JSON.parse(fs.readFileSync(path.join(p,marker),'utf8')).managedBy==='sync-plugins.cjs'))
        throw Error('同名实体未托管，保留原件');
      paths.add(p);
    }
  }
  if(clean) for(const dir of t.legacySkillDirs) for(const n of sel.sharedSkills) paths.add(path.join(dir,n));
  if(restoreBackup) for(const p of roots[2]) paths.add(p);
  for (const p of paths) if(!allowed(t,p)) throw Error('目标不在管理范围');
  return [...paths];
}
function begin(home,key,t,paths,previous,kind) {
  const id=crypto.randomUUID(),folder=path.join(home,'.awo-history'),file=path.join(folder,id+'.json');
  checkParent(file);
  const rows=paths.map(p=>({p,before:tree(p)}));
  const batch={id,key,kind,at:new Date().toISOString(),previous:previous??null,rows,status:'pending'};
  function save() {
    fs.mkdirSync(folder,{recursive:true,mode:0o700});
    const temp=file+'.tmp';
    fs.writeFileSync(temp,JSON.stringify(batch),{mode:0o600,flag:'wx'});
    fs.renameSync(temp,file);
  }
  save();
  const skip=new Set();
  return {id,preserveConfig(){
    for(const p of configPaths(t))if(!t.skillsManifestFile||!p.startsWith(t.skillsManifestFile))skip.add(p);
  },finish(next){
    for(const r of rows) r.after=hash(tree(r.p));
    batch.rows=rows.filter(r=>r.after!==hash(r.before));
    batch.next=hash(next??null);
    if (!batch.rows.length && batch.next===hash(batch.previous)) {fs.unlinkSync(file);return null;}
    batch.status='done';save();return id;
  },abort(){
    let failed=false;
    for (const r of [...rows].reverse()) try{if(!skip.has(r.p))restore(r.p,r.before);}catch(_){failed=true;}
    batch.status=failed?'needs-review':'reverted';batch.rows=failed?rows:[];save();
    if(failed) throw Error('自动回滚需复核 '+id);
  }};
}
function history(home,id) {
  const folder=path.join(home,'.awo-history');
  if(!stat(folder))return [];
  if(!stat(folder).isDirectory())throw Error('历史目录异常');
  return fs.readdirSync(folder).filter(n=>/^[0-9a-f-]{36}\.json$/.test(n)&&(!id||n===id+'.json')).map(n=>{
    const file=path.join(folder,n);
    if(!stat(file).isFile())throw Error('批次文件异常');
    const b=JSON.parse(fs.readFileSync(file,'utf8'));
    if(id)return b;
    return {id:b.id,at:b.at,key:b.key,status:b.status,kind:b.kind,changes:b.rows.length};
  }).sort((a,b)=>b.at.localeCompare(a.at));
}
function rollback(home,id,targets,state,apply,commit) {
  if(!/^[0-9a-f-]{36}$/.test(id)) throw Error('批次号无效');
  const b=history(home,id)[0];
  if(!b || b.status!=='done'|| !Object.hasOwn(targets,b.key))throw Error('无可恢复批次');
  const t=targets[b.key],current=state[b.key]??null;
  if(hash(current)!==b.next)throw Error('本端托管记录已变化');
  for (const r of b.rows) if(!allowed(t,r.p)||hash(tree(r.p))!==r.after) throw Error('同步后文件已变化，保留现场');
  const result={id,key:b.key,changes:b.rows.length,applied:apply};
  if(apply){
    const undo=begin(home,b.key,t,b.rows.map(r=>r.p),current,'rollback');
    try{
      for(const r of [...b.rows].reverse())restore(r.p,r.before,r.after);
      commit(b.key,b.previous);
      result.undo=undo.finish(b.previous);
    }catch(e){undo.abort();commit(b.key,current);throw e;}
  }
  return result;
}
module.exports={plan,begin,history,rollback,exactLink,verifyShell,fingerprint};

