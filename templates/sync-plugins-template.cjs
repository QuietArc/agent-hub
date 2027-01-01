#!/usr/bin/env node
'use strict';
// 自动生成。请修改 scripts 下的源码，再运行 node scripts/build.cjs。
const awo_core_transaction = (() => {
const module = { exports: {} };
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


return module.exports;
})();

const awo_core_common = (() => {
const module = { exports: {} };
'use strict';
const fs = require('fs');
const path = require('path');

const { execSync } = require('child_process');
function isDesktopProcessRunning(pattern) {
  if (process.env.AWO_IGNORE_PROCESS_CHECK === '1') return false;
  try {
    const out = execSync(
      `powershell -NoProfile -Command "Get-Process | Where-Object { $_.ProcessName -match '${pattern}' } | Select-Object -ExpandProperty ProcessName"`,
      { encoding: 'utf8' }
    );
    return out
      .split(/\r?\n/)
      .map((s) => s.trim())
      .filter((s) => s && !s.toLowerCase().includes('sandbox-service')).length > 0;
  } catch (_) {
    return false;
  }
}

function ensureDir(dirPath) {
  if (!fs.existsSync(dirPath)) fs.mkdirSync(dirPath, { recursive: true });
}

/**
 * 检测目录或文件是否为符号链接 / Windows NTFS Junction（硬性约束：扫描时一律跳过过渡联接点）
 */
function isSymlinkOrJunction(targetPath) {
  try {
    return fs.lstatSync(targetPath).isSymbolicLink();
  } catch (_) {
    return false;
  }
}


function readJsonSafe(filePath, fallback) {
  try {
    if (!fs.existsSync(filePath)) return fallback;
    const raw = fs.readFileSync(filePath, 'utf8').replace(/^\uFEFF/, '');
    return JSON.parse(raw);
  } catch (_) {
    return fallback;
  }
}

const SLEEP_BUFFER = new Int32Array(new SharedArrayBuffer(4));
function sleepSync(ms) {
  if (ms <= 0) return;
  try {
    Atomics.wait(SLEEP_BUFFER, 0, 0, ms);
  } catch (_) {
    const end = Date.now() + ms;
    while (Date.now() < end) {}
  }
}

/**
 * 原子写入 JSON（UTF-8 无 BOM）：写同目录 .tmp 后原子 rename，旧文件合法时自动更新 .bak
 */
function writeJsonAtomic(filePath, data, options = {}) {
  ensureDir(path.dirname(filePath));
  const bakPath = `${filePath}.bak`;
  const tmpPath = `${filePath}.tmp.${process.pid}.${Date.now()}-${Math.random()
    .toString(36)
    .slice(2, 6)}`;
  const serialized = JSON.stringify(data, null, 2) + '\n';

  if (!options.skipBackup && fs.existsSync(filePath)) {
    try {
      const existingRaw = fs.readFileSync(filePath, 'utf8').replace(/^\uFEFF/, '').trim();
      if (existingRaw) {
        JSON.parse(existingRaw);
        fs.copyFileSync(filePath, bakPath);
      }
    } catch (_) {}
  }

  fs.writeFileSync(tmpPath, serialized, { encoding: 'utf8' });
  let lastErr = null;
  for (let attempt = 0; attempt < 5; attempt++) {
    try {
      fs.renameSync(tmpPath, filePath);
      return;
    } catch (err) {
      lastErr = err;
      sleepSync(25 * (attempt + 1));
    }
  }
  try {
    if (fs.existsSync(tmpPath)) fs.unlinkSync(tmpPath);
  } catch (_) {}
  throw lastErr;
}

// 已存在的配置损坏时必须停用自动写入，避免回退到默认全端名单。
function readAgentConfig(files) {
  for (const file of files) {
    if (!fs.existsSync(file)) continue;
    try {
      const cfg = JSON.parse(fs.readFileSync(file,'utf8').replace(/^\uFEFF/,''));
      if (cfg && typeof cfg==='object' && !Array.isArray(cfg) &&
          (!Object.hasOwn(cfg,'enabledAgents') || (Array.isArray(cfg.enabledAgents) &&
            cfg.enabledAgents.every(k=>typeof k==='string' && k.trim())))) return cfg;
    } catch (_) {}
    return {enabledAgents:[],invalidConfig:true};
  }
  return {};
}

// 仅使用实体的身份。改名不变，同路径换目录后失效。
function fileIdentity(file) {
  const st = fs.lstatSync(file,{bigint:true,throwIfNoEntry:false});
  if (!st || st.isSymbolicLink() || (!st.isDirectory() && !st.isFile())) return '';
  return [st.dev,st.ino,st.birthtimeNs].join('-');
}

function normalizeWinPath(p) {
  if (!p || typeof p !== 'string') return '';
  return path.resolve(p.replace(/^\\\\\?\\/, '')).replace(/[\\/]+$/, '');
}

function samePath(a, b) {
  if (!a || !b) return false;
  return normalizeWinPath(a).toLowerCase() === normalizeWinPath(b).toLowerCase();
}

function normalizeAgentKeyAlias(k) {
  const s = String(k || '').trim().toLowerCase();
  if (s === 'dsh' || s === 'deepseek-harness' || s === 'deepseek') return 'deepseekharness';
  return s;
}


// 同步任务可能阻塞事件循环，活进程持锁不依赖计时器续期。
function withFileLock(lockPath, fn, ctx = {}) {
  const {lockMaxWaitMs = 6000, lockRetryIntervalMs = 60, lockStaleMs = 10000, jitter = 25} = ctx;
  ensureDir(path.dirname(lockPath));
  const deadline = Date.now() + lockMaxWaitMs;
  const token = require('node:crypto').randomUUID();
  const owner = {pid:process.pid, token, agent:ctx.agentKey, time:Date.now()};
  const inspect = () => readJsonSafe(lockPath, null);
  function abandoned() {
    const old = inspect();
    if (!Number.isSafeInteger(old?.pid) || old.pid <= 0) return false;
    const st = fs.lstatSync(lockPath, {throwIfNoEntry:false});
    if (!st?.isFile() || Date.now() - st.mtimeMs <= lockStaleMs) return false;
    try { process.kill(old.pid, 0); return false; }
    catch (err) { return err.code === 'ESRCH'; }
  }
  function reclaim() {
    if (!abandoned()) return;
    // 并发竞争者不能根据同一次过期判断移除后继锁。
    const guard = lockPath + '.reap';
    let fd;
    try {
      fd = fs.openSync(guard, 'wx');
      if (abandoned()) fs.unlinkSync(lockPath);
    } catch (err) {
      if (!['ENOENT','EEXIST'].includes(err.code)) throw err;
    } finally {
      if (fd !== undefined) { fs.closeSync(fd); fs.unlinkSync(guard); }
    }
  }
  do {
    let fd;
    try { fd = fs.openSync(lockPath, 'wx'); }
    catch (err) {
      if (err.code !== 'EEXIST') throw err;
      reclaim();
      sleepSync(lockRetryIntervalMs + Math.floor(Math.random() * jitter));
      continue;
    }
    try {
      fs.writeFileSync(fd, JSON.stringify(owner), 'utf8');
      return fn();
    } finally {
      fs.closeSync(fd);
      if (inspect()?.token === token) fs.unlinkSync(lockPath);
    }
  } while (Date.now() <= deadline);
  const err = Error('获取文件锁超时 ' + lockPath);
  err.code = 'LOCK_TIMEOUT';
  throw err;
}

function retentionDays(config) {
  const raw=process.env.AWO_DELETED_RETENTION_DAYS ?? config.deletedRetentionDays ?? 7;
  const n=Number(raw);
  if (!['number','string'].includes(typeof raw) || !Number.isFinite(n) || n<=0 ||
      !Number.isFinite(new Date(Date.now()+n*86400000).getTime())) throw Error('归档保留期无效，停止写入');
  return n;
}

module.exports = { readAgentConfig, retentionDays, fileIdentity, ensureDir, isSymlinkOrJunction, readJsonSafe, sleepSync, writeJsonAtomic,
  withFileLock, normalizeWinPath, samePath, isDesktopProcessRunning, normalizeAgentKeyAlias };

return module.exports;
})();


/**
 * 跨 Agent 公共 Skill / Plugin / MCP 双向同步、卸载与体检脚本
 * 版本：v3.5.0
 * 真源目录：<HUB_ROOT>\Plugin\{skill, plugin, mcp}（可通过 AI_AGENT_PLUGIN_ROOT 环境变量临时覆盖做隔离测试）
 *
 * 用法：
 *   node sync-plugins.cjs --target antigravity
 *   node sync-plugins.cjs --target antigravity,cursor,claude,codex
 *   node sync-plugins.cjs --target all
 *   node sync-plugins.cjs --target antigravity --hook
 *   node sync-plugins.cjs --target antigravity --clean-legacy
 *   node sync-plugins.cjs --uninstall --target <agent> [--restore-backup]
 *   node sync-plugins.cjs --doctor
 *   node sync-plugins.cjs --version
 */

const fs = require('fs');
const path = require('path');
const os = require('os');
const { execFileSync } = require('child_process');

const tx=awo_core_transaction;
const SCRIPT_VERSION = '3.5.5';

const PLUGIN_ROOT = process.env.AI_AGENT_PLUGIN_ROOT || path.join((path.basename(__dirname) === '_tools' ? path.resolve(__dirname, '../..') : path.join(require('node:os').homedir(), 'AgentHub')), 'Plugin');
const SHARED_SKILL_DIR = path.join(PLUGIN_ROOT, 'skill');
const SHARED_PLUGIN_DIR = path.join(PLUGIN_ROOT, 'plugin');
const SHARED_MCP_FILE = path.join(PLUGIN_ROOT, 'mcp', 'servers.json');
const TOOLS_DIR = path.join(PLUGIN_ROOT, '_tools');
const BACKUP_ROOT = path.join(PLUGIN_ROOT, '_backup');
const ARCHIVE_ROOT = path.join(PLUGIN_ROOT, '_archive');
const STATE_FILE = path.join(TOOLS_DIR, 'managed-state.json');
const LOCK_FILE = path.join(TOOLS_DIR, 'plugin-sync.lock');
const ERROR_LOG = path.join(TOOLS_DIR, 'sync-error.log');
const HOME = process.env.AWO_TEST_HOME || os.homedir();

const MAX_LOG_BYTES = 1024 * 1024;
const MAX_LOG_BACKUPS = 3;
const LOCK_MAX_WAIT_MS = Number(process.env.AWO_LOCK_WAIT_MS) || 6000;
const LOCK_RETRY_INTERVAL_MS = 60;
const LOCK_STALE_MS = 10000;

const TOML_START = '# >>> MANAGED BY sync-plugins.cjs (DO NOT EDIT MANUALLY) >>>';
const TOML_END = '# <<< MANAGED BY sync-plugins.cjs <<<';

const DSH_YAML_START = '# >>> MANAGED BY sync-plugins.cjs (DO NOT EDIT MANUALLY) >>>';
const DSH_YAML_END = '# <<< MANAGED BY sync-plugins.cjs <<<';

const TARGETS = {
  antigravity: {
    name: 'Antigravity',
    detectDir: path.join(HOME, '.gemini', 'config'),
    skillsDir: path.join(HOME, '.gemini', 'config', 'skills'),
    skillsManifestFile: path.join(HOME, '.gemini', 'config', 'skills.json'),
    pluginsDir: path.join(HOME, '.gemini', 'config', 'plugins'),
    mcpJsonFile: path.join(HOME, '.gemini', 'config', 'mcp_config.json'),
    mcpTomlFile: null,
    dshPatchFiles: null,
    envExpandMode: 'expand',
    legacySkillDirs: [path.join(HOME, '.gemini', 'skills')],
  },
  cursor: {
    name: 'Cursor',
    detectDir: path.join(HOME, '.cursor'),
    skillsDir: path.join(HOME, '.cursor', 'skills'),
    pluginsDir: null,
    mcpJsonFile: path.join(HOME, '.cursor', 'mcp.json'),
    mcpTomlFile: null,
    dshPatchFiles: null,
    envExpandMode: 'expand',
    legacySkillDirs: [],
  },
  claude: {
    name: 'Claude Code',
    detectDir: path.join(HOME, '.claude'),
    skillsDir: path.join(HOME, '.claude', 'skills'),
    pluginsDir: path.join(HOME, '.claude', 'plugins'),
    mcpJsonFile: path.join(HOME, '.claude.json'),
    mcpTomlFile: null,
    dshPatchFiles: null,
    envExpandMode: 'claude-native',
    legacySkillDirs: [],
  },
  codex: {
    name: 'Codex',
    detectDir: path.join(HOME, '.codex'),
    skillsDir: path.join(HOME, '.codex', 'skills'),
    pluginsDir: null,
    mcpJsonFile: null,
    mcpTomlFile: path.join(HOME, '.codex', 'config.toml'),
    dshPatchFiles: null,
    envExpandMode: 'codex-env-vars',
    legacySkillDirs: [],
  },
  deepseekharness: {
    name: 'DeepSeek Harness',
    detectDir: process.env.DSH_HOME || path.join(HOME, '.dsh'),
    skillsDir: path.join(process.env.DSH_HOME || path.join(HOME, '.dsh'), 'skills'),
    pluginsDir: null, // DSH 插件为 Cordis npm bundle，保留其专有 plugins/，不混入 Claude/Antigravity 插件目录
    mcpJsonFile: null,
    mcpTomlFile: null,
    dshPatchFiles: [
      path.join(
        process.env.DSH_HOME || path.join(HOME, '.dsh'),
        'profiles',
        'desktop',
        'cordis.patch.yml'
      ),
    ],
    envExpandMode: 'expand',
    legacySkillDirs: [],
  },
};

// ===================== 基础工具、日志轮转、原子读写与跨进程锁 =====================

const { readAgentConfig, ensureDir, readJsonSafe, sleepSync, writeJsonAtomic, isSymlinkOrJunction: isReparsePoint, normalizeAgentKeyAlias: normalizeTargetKeyAlias, withFileLock: lock } = awo_core_common;
function rotateLogIfNeeded(logPath) {
  try {
    if (!fs.existsSync(logPath)) return;
    const stat = fs.statSync(logPath);
    if (stat.size < MAX_LOG_BYTES) return;
    for (let i = MAX_LOG_BACKUPS; i >= 1; i--) {
      const older = `${logPath}.${i}`;
      const prev = i === 1 ? logPath : `${logPath}.${i - 1}`;
      if (i === MAX_LOG_BACKUPS && fs.existsSync(older)) {
        fs.unlinkSync(older);
      }
      if (fs.existsSync(prev)) {
        fs.renameSync(prev, older);
      }
    }
  } catch (_) {}
}

function logError(err, context = '') {
  try {
    ensureDir(TOOLS_DIR);
    rotateLogIfNeeded(ERROR_LOG);
    const prefix = context ? `[${context}] ` : '';
    const detail = err && err.stack ? err.stack : String(err);
    fs.appendFileSync(ERROR_LOG, `[${new Date().toISOString()}] ${prefix}${detail}\n`, 'utf8');
  } catch (_) {}
}


/**
 * 严格读取托管状态文件（如 managed-state.json）：
 * 主文件损坏时依次尝试读取 .bak 恢复；若仍失败则直接抛错中止，绝不用空对象 {} 覆盖导致孤儿托管项！
 */
function readStateJsonStrict(filePath, emptyFallback = {}) {
  const bakPath = `${filePath}.bak`;
  const tryParse = (target) => {
    const raw = fs.readFileSync(target, 'utf8').replace(/^\uFEFF/, '').trim();
    if (!raw) return { empty: true, value: null };
    const parsed = JSON.parse(raw);
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      throw new Error('Root JSON value must be an object');
    }
    return { empty: false, value: parsed };
  };

  if (!fs.existsSync(filePath)) {
    if (fs.existsSync(bakPath)) {
      try {
        const bakRes = tryParse(bakPath);
        if (!bakRes.empty) {
          logError(`主状态文件缺失，已从 .bak 恢复: ${bakPath}`, 'STATE_RECOVER');
          writeJsonAtomic(filePath, bakRes.value);
          return bakRes.value;
        }
      } catch (_) {}
    }
    return { ...emptyFallback };
  }

  try {
    const res = tryParse(filePath);
    if (!res.empty) return res.value;
    if (fs.existsSync(bakPath)) {
      const bakRes = tryParse(bakPath);
      if (!bakRes.empty) {
        logError(`主状态文件为空白，已从 .bak 恢复: ${filePath}`, 'STATE_RECOVER');
        writeJsonAtomic(filePath, bakRes.value);
        return bakRes.value;
      }
    }
    return { ...emptyFallback };
  } catch (primaryErr) {
    logError(`检测到状态文件损坏 (${filePath}): ${primaryErr.message}`, 'STATE_CORRUPT');
    if (fs.existsSync(bakPath)) {
      try {
        const bakRes = tryParse(bakPath);
        if (!bakRes.empty) {
          const corruptCopy = `${filePath}.corrupt.${Date.now()}`;
          try {
            fs.copyFileSync(filePath, corruptCopy);
          } catch (_) {}
          writeJsonAtomic(filePath, bakRes.value, { skipBackup: true });
          logError(`已从 ${bakPath} 恢复状态文件，损坏副本保存于 ${corruptCopy}`, 'STATE_RECOVER');
          return bakRes.value;
        }
      } catch (bakErr) {
        throw new Error(
          `State file "${filePath}" is corrupted (${primaryErr.message}) and backup "${bakPath}" also failed (${bakErr.message}); aborting.`
        );
      }
    }
    throw new Error(
      `State file "${filePath}" is corrupted (${primaryErr.message}) and no valid backup "${bakPath}" exists; aborting.`
    );
  }
}

/**
 * 严格读取下游 Agent 的 JSON 配置：文件不存在或全空白时返回 emptyFallback；
 * 若文件非空但存在 JSON 语法错误，直接抛错中止，绝不用空对象覆盖用户已有配置！
 */
function readJsonStrictOrInit(filePath, emptyFallback) {
  if (!fs.existsSync(filePath)) return emptyFallback;
  const raw = fs.readFileSync(filePath, 'utf8').replace(/^\uFEFF/, '').trim();
  if (!raw) return emptyFallback;
  try {
    const parsed = JSON.parse(raw);
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      throw new Error('Root JSON value must be an object');
    }
    return parsed;
  } catch (err) {
    throw new Error(`Invalid JSON in "${filePath}": ${err.message}`);
  }
}

/**
 * 严格读取公共 MCP 清单 servers.json：语法错误或缺少 mcpServers 对象时立即抛错，防止误清空下游 Agent 配置
 */
function readSharedMcpStrict(mcpFilePath) {
  if (!fs.existsSync(mcpFilePath)) {
    throw new Error(`Shared MCP registry not found: "${mcpFilePath}"`);
  }
  const raw = fs.readFileSync(mcpFilePath, 'utf8').replace(/^\uFEFF/, '').trim();
  if (!raw) {
    throw new Error(`Shared MCP registry is empty: "${mcpFilePath}"`);
  }
  let parsed;
  try {
    parsed = JSON.parse(raw);
  } catch (err) {
    throw new Error(`Invalid JSON in shared MCP registry "${mcpFilePath}": ${err.message}`);
  }
  if (
    !parsed ||
    typeof parsed !== 'object' ||
    !parsed.mcpServers ||
    typeof parsed.mcpServers !== 'object' ||
    Array.isArray(parsed.mcpServers)
  ) {
    throw new Error(`"${mcpFilePath}" must contain a top-level "mcpServers" object`);
  }
  return parsed.mcpServers;
}

function withFileLock(lockPath, fn) {
  return lock(lockPath, fn, { lockMaxWaitMs: LOCK_MAX_WAIT_MS,
    lockRetryIntervalMs: LOCK_RETRY_INTERVAL_MS, lockStaleMs: LOCK_STALE_MS });
}

// ===================== 联接、归档与备份工具（不直接删除用户实体目录） =====================



/**
 * 安全移除联接点或移动非联接实体文件/目录到 _archive（硬性约束：绝不静默 rmSync 删除用户真实目录）
 */
function removeLinkOrArchiveRealPath(targetPath, reasonTag = 'cleanup') {
  if (!fs.existsSync(targetPath) && !isReparsePoint(targetPath)) return null;
  if (isReparsePoint(targetPath)) {
    fs.unlinkSync(targetPath);
    return null;
  }
  ensureDir(ARCHIVE_ROOT);
  const stamp = new Date().toISOString().replace(/[:.]/g, '-');
  let archiveDest = path.join(ARCHIVE_ROOT, `${stamp}_${reasonTag}_${path.basename(targetPath)}`);
  let seq = 1;
  while (fs.existsSync(archiveDest)) {
    archiveDest = path.join(ARCHIVE_ROOT, `${stamp}_${reasonTag}_${seq++}_${path.basename(targetPath)}`);
  }
  try {
    fs.renameSync(targetPath, archiveDest);
  } catch (_) {
    fs.cpSync(targetPath, archiveDest, { recursive: true });
    fs.rmSync(targetPath, { recursive: true, force: true });
  }
  return archiveDest;
}

/**
 * 跨盘符安全备份实体目录（避免 C: -> D: renameSync 触发 EXDEV 错误），备份成功后再移除原目录
 */
function backupAndRemoveRealDir(realDirPath, backupBaseDir, targetKey, kind, itemName) {
  const stamp = new Date().toISOString().replace(/[:.]/g, '-');
  const destDir = path.join(backupBaseDir, `${targetKey}_${stamp}`, `${kind}_${itemName}`);
  ensureDir(path.dirname(destDir));
  fs.cpSync(realDirPath, destDir, { recursive: true });
  fs.rmSync(realDirPath, { recursive: true, force: true });
  return destDir;
}

function createDirLink(linkPath,sourcePath) {
  fs.symlinkSync(sourcePath,linkPath,process.platform==='win32'?'junction':'dir');
}

function listSharedSkills() {
  if (!fs.existsSync(SHARED_SKILL_DIR)) return [];
  return fs
    .readdirSync(SHARED_SKILL_DIR, { withFileTypes: true })
    .filter(
      (e) =>
        e.isDirectory() &&
        !e.name.startsWith('.') &&
        !e.name.startsWith('_') &&
        fs.existsSync(path.join(SHARED_SKILL_DIR, e.name, 'SKILL.md'))
    )
    .map((e) => e.name)
    .sort();
}

function listSharedPlugins() {
  if (!fs.existsSync(SHARED_PLUGIN_DIR)) return [];
  return fs
    .readdirSync(SHARED_PLUGIN_DIR, { withFileTypes: true })
    .filter((e) => e.isDirectory() && !e.name.startsWith('.') && !e.name.startsWith('_'))
    .map((e) => e.name)
    .sort();
}

// ===================== MCP ${env:XXX} 环境变量占位解析（任务 3.3） =====================

const ENV_PLACEHOLDER_RE = /\$\{env:([A-Za-z_][A-Za-z0-9_]*)\}/g;

/**
 * 扫描单个或多个 MCP 配置中引用的 ${env:VAR} 占位符及当前宿主环境是否已设置
 */
function inspectMcpEnvPlaceholders(sharedServers) {
  const referenced = [];
  const missing = [];
  const visit = (serverName, fieldPath, val) => {
    if (typeof val === 'string') {
      let m;
      ENV_PLACEHOLDER_RE.lastIndex = 0;
      while ((m = ENV_PLACEHOLDER_RE.exec(val)) !== null) {
        const varName = m[1];
        const isSet =
          Object.prototype.hasOwnProperty.call(process.env, varName) &&
          String(process.env[varName]).length > 0;
        const item = { server: serverName, field: fieldPath, envVar: varName, isSet };
        referenced.push(item);
        if (!isSet) missing.push(item);
      }
    } else if (Array.isArray(val)) {
      val.forEach((v, idx) => visit(serverName, `${fieldPath}[${idx}]`, v));
    } else if (val && typeof val === 'object') {
      for (const [k, v] of Object.entries(val)) {
        visit(serverName, fieldPath ? `${fieldPath}.${k}` : k, v);
      }
    }
  };
  for (const [sName, cfg] of Object.entries(sharedServers || {})) {
    visit(sName, '', cfg);
  }
  return { referenced, missing };
}

function transformEnvString(str, mode) {
  if (typeof str !== 'string') return str;
  return str.replace(ENV_PLACEHOLDER_RE, (fullMatch, varName) => {
    if (mode === 'claude-native') {
      return `\${${varName}}`;
    }
    if (Object.prototype.hasOwnProperty.call(process.env, varName)) {
      return process.env[varName];
    }
    return fullMatch; // 环境变量未设置时保留原占位符，由 --doctor 提示
  });
}

function transformMcpValueDeep(val, mode) {
  if (typeof val === 'string') return transformEnvString(val, mode);
  if (Array.isArray(val)) return val.map((v) => transformMcpValueDeep(v, mode));
  if (val && typeof val === 'object') {
    const out = {};
    for (const [k, v] of Object.entries(val)) {
      out[k] = transformMcpValueDeep(v, mode);
    }
    return out;
  }
  return val;
}

// ===================== Skill / Plugin 同步引擎 =====================

const SHELL_MARKER_FILE = '.sync-managed.json';

function removeManagedPluginShell(shellDir) {
  if (!fs.existsSync(shellDir) && !isReparsePoint(shellDir)) return;
  if (isReparsePoint(shellDir)) {
    removeLinkOrArchiveRealPath(shellDir, 'shell-link');
    return;
  }
  tx.verifyShell(shellDir,path.join(SHARED_PLUGIN_DIR,path.basename(shellDir)),SHELL_MARKER_FILE);
  // 只移除已核实的联接，其余文件保留在归档中。
  for (const child of fs.readdirSync(shellDir, { withFileTypes: true })) {
    const childPath = path.join(shellDir, child.name);
    if (isReparsePoint(childPath)) {
      removeLinkOrArchiveRealPath(childPath, 'shell-sublink');
    }
  }
  removeLinkOrArchiveRealPath(shellDir, 'managed-shell');
}

function syncSinglePluginShell(srcPath, dstPath) {
  let changed = false;
  if (isReparsePoint(dstPath)) {
    removeLinkOrArchiveRealPath(dstPath, 'replace-link-with-shell');
    changed = true;
  }
  if (!fs.existsSync(dstPath)) {
    ensureDir(dstPath);
    changed = true;
  }

  const files=Object.create(null);
  const expectedNames = new Set([SHELL_MARKER_FILE]);
  if (fs.readdirSync(dstPath).length) tx.verifyShell(dstPath,srcPath,SHELL_MARKER_FILE);
  for (const entry of fs.readdirSync(srcPath, { withFileTypes: true })) {
    if (entry.name.startsWith('.')) continue;
    if (
      entry.isDirectory() &&
      entry.name === 'agents' &&
      fs.existsSync(path.join(srcPath, 'agents', 'README.md'))
    ) {
      continue;
    }
    expectedNames.add(entry.name);
    const sItem = path.join(srcPath, entry.name);
    const dItem = path.join(dstPath, entry.name);

    if (entry.isDirectory()) {
      if (isReparsePoint(dItem)) {
        let existingTarget = '';
        try {
          existingTarget = path.resolve(fs.readlinkSync(dItem)).replace(/[\\/]+$/, '');
        } catch (_) {}
        if (existingTarget.toLowerCase() === path.resolve(sItem).toLowerCase()) {
          continue;
        }
        removeLinkOrArchiveRealPath(dItem, 'retarget-sublink');
      } else if (fs.existsSync(dItem)) {
        removeLinkOrArchiveRealPath(dItem, 'shell-real-subdir');
      }
      createDirLink(dItem, sItem);
      changed = true;
    } else if (entry.isFile()) {
      const hash=files[entry.name]=tx.fingerprint(sItem);
      const old=fs.lstatSync(dItem,{throwIfNoEntry:false});
      if (old?.isFile() && tx.fingerprint(dItem)===hash) continue;
      if (old?.isSymbolicLink()) removeLinkOrArchiveRealPath(dItem,'shell-file-link');
      const stage=dItem+'.tmp-'+require('node:crypto').randomUUID();
      try {
        fs.copyFileSync(sItem,stage,fs.constants.COPYFILE_EXCL);
        if (tx.fingerprint(stage)!==hash) throw Error('插件来源已变化');
        fs.renameSync(stage,dItem);
      } finally {try {fs.unlinkSync(stage);} catch (_) {}}
      changed=true;
    }
  }

  for (const existing of fs.readdirSync(dstPath, { withFileTypes: true })) {
    if (!expectedNames.has(existing.name)) {
      const extraPath = path.join(dstPath, existing.name);
      removeLinkOrArchiveRealPath(extraPath, 'shell-extra');
      changed = true;
    }
  }

  const markerPath = path.join(dstPath, SHELL_MARKER_FILE);
  const resolvedSrc = path.resolve(srcPath);
  const existingMarker = readJsonSafe(markerPath, null);
  if (!existingMarker || existingMarker.source !== resolvedSrc || JSON.stringify(existingMarker.files)!==JSON.stringify(files)) {
    writeJsonAtomic(
      markerPath,
      { managedBy: 'sync-plugins.cjs', version: SCRIPT_VERSION, source: resolvedSrc, files },
      { skipBackup: true }
    );
    changed = true;
  }
  return changed;
}

function syncShellPluginCollection({
  sourceRoot,
  targetDir,
  sharedNames,
  prevManagedNames,
  targetKey = 'antigravity',
  backupRoot = BACKUP_ROOT,
}) {
  if (!targetDir) return { skipped: true, reason: 'not-supported-by-target', managed: [] };
  ensureDir(targetDir);

  const sharedSet = new Set(sharedNames);
  const prevSet = new Set(Array.isArray(prevManagedNames) ? prevManagedNames : []);
  const summary = { linked: [], updated: [], skipped: [], removed: [], backedUp: [] };

  for (const entry of fs.readdirSync(targetDir, { withFileTypes: true })) {
    const entryPath = path.join(targetDir, entry.name);
    if (!prevSet.has(entry.name)) continue;
    const marker = !isReparsePoint(entryPath)
      ? readJsonSafe(path.join(entryPath, SHELL_MARKER_FILE), null)
      : null;
    const isManaged =
      (marker?.managedBy === 'sync-plugins.cjs' && sameManifestPath(marker.source,path.join(sourceRoot,entry.name))) ||
      tx.exactLink(entryPath,path.join(sourceRoot,entry.name));
    if (isManaged && !sharedSet.has(entry.name)) {
      removeManagedPluginShell(entryPath);
      summary.removed.push(entry.name);
    }
  }

  for (const name of sharedNames) {
    const srcPath = path.join(sourceRoot, name);
    const dstPath = path.join(targetDir, name);
    if (isReparsePoint(dstPath) && !tx.exactLink(dstPath,srcPath)) throw Error('同名专有插件联接');
    const existedBefore = fs.existsSync(dstPath) || isReparsePoint(dstPath);

    if (existedBefore && !isReparsePoint(dstPath)) {
      const marker = readJsonSafe(path.join(dstPath, SHELL_MARKER_FILE), null);
      if (!marker || marker.managedBy !== 'sync-plugins.cjs') {
        const backupPath = backupAndRemoveRealDir(dstPath, backupRoot, targetKey, 'plugin', name);
        summary.backedUp.push({ name, backupPath });
      }
    }

    const wasNew = !fs.existsSync(dstPath) && !isReparsePoint(dstPath);
    const changed = syncSinglePluginShell(srcPath, dstPath);
    if (wasNew) summary.linked.push(name);
    else if (changed) summary.updated.push(name);
    else summary.skipped.push(name);
  }

  return { ...summary, managed: sharedNames };
}

function syncLinkedCollection({
  sourceRoot,
  targetDir,
  sharedNames,
  prevManagedNames,
  targetKey = 'agent',
  kind = 'item',
  backupRoot = BACKUP_ROOT,
}) {
  if (!targetDir) return { skipped: true, reason: 'not-supported-by-target', managed: [] };
  ensureDir(targetDir);

  const sharedSet = new Set(sharedNames);
  const prevSet = new Set(Array.isArray(prevManagedNames) ? prevManagedNames : []);
  const summary = { linked: [], updated: [], skipped: [], removed: [], backedUp: [] };

  for (const entry of fs.readdirSync(targetDir, { withFileTypes: true })) {
    const entryPath = path.join(targetDir, entry.name);
    if (!isReparsePoint(entryPath)) continue;

    if (prevSet.has(entry.name) && !sharedSet.has(entry.name) &&
        tx.exactLink(entryPath,path.join(sourceRoot,entry.name))) {
      removeLinkOrArchiveRealPath(entryPath, `${targetKey}-${kind}`);
      summary.removed.push(entry.name);
    }
  }

  for (const name of sharedNames) {
    const srcPath = path.join(sourceRoot, name);
    const dstPath = path.join(targetDir, name);

    if (isReparsePoint(dstPath)) {
      if (!tx.exactLink(dstPath,srcPath)) throw Error('同名专有联接，跳过写入');
      summary.skipped.push(name);
      continue;
    } else if (fs.existsSync(dstPath)) {
      const stat = fs.lstatSync(dstPath);
      if (stat.isDirectory()) {
        const backupPath = backupAndRemoveRealDir(dstPath, backupRoot, targetKey, kind, name);
        summary.backedUp.push({ name, backupPath });
      } else {
        removeLinkOrArchiveRealPath(dstPath, `${targetKey}-conflict-file`);
      }
      createDirLink(dstPath, srcPath);
      summary.updated.push(name);
    } else {
      createDirLink(dstPath, srcPath);
      summary.linked.push(name);
    }
  }

  return { ...summary, managed: sharedNames };
}

function normalizeManifestPath(dirPath) {
  return path.resolve(dirPath).replace(/\\/g, '/').replace(/\/+$/, '');
}

function sameManifestPath(a, b) {
  if (typeof a !== 'string' || typeof b !== 'string') return false;
  const na = normalizeManifestPath(a);
  const nb = normalizeManifestPath(b);
  return process.platform === 'win32' ? na.toLowerCase() === nb.toLowerCase() : na === nb;
}

function syncManifestCollection({
  previousSource,
  sourceRoot,
  manifestFile,
  cleanupDir,
  sharedNames,
  prevManagedNames,
}) {
  const normalizedSource = normalizeManifestPath(sourceRoot);
  const manifest = readJsonStrictOrInit(manifestFile, { entries: [] });
  if (!Array.isArray(manifest.entries)) {
    manifest.entries = [];
  }

  let foundIndex = -1;
  const nextEntries = [];
  for (const entry of manifest.entries) {
    if (
      entry &&
      typeof entry === 'object' &&
      typeof entry.path === 'string' &&
      (sameManifestPath(entry.path, normalizedSource) || (previousSource && sameManifestPath(entry.path,previousSource)))
    ) {
      if (foundIndex === -1) {
        foundIndex = nextEntries.length;
        nextEntries.push({ ...entry, path: normalizedSource });
      }
      continue;
    }
    nextEntries.push(entry);
  }

  let action = 'unchanged';
  if (foundIndex === -1) {
    nextEntries.push({ path: normalizedSource });
    action = 'added';
  } else if (
    manifest.entries.length !== nextEntries.length ||
    (manifest.entries[foundIndex] && manifest.entries[foundIndex].path !== normalizedSource)
  ) {
    action = 'updated';
  }

  manifest.entries = nextEntries;
  if(action!=='unchanged') writeJsonAtomic(manifestFile, manifest);

  const cleanedJunctions = [];
  if (cleanupDir && fs.existsSync(cleanupDir)) {
    const prevSet = new Set(Array.isArray(prevManagedNames) ? prevManagedNames : []);
    for (const entry of fs.readdirSync(cleanupDir, { withFileTypes: true })) {
      const entryPath = path.join(cleanupDir, entry.name);
      if (!isReparsePoint(entryPath)) continue;

      if (prevSet.has(entry.name) && tx.exactLink(entryPath,path.join(SHARED_SKILL_DIR,entry.name))) {
        removeLinkOrArchiveRealPath(entryPath, 'agy-stale-junction');
        cleanedJunctions.push(entry.name);
      }
    }
  }

  return {
    mode: 'manifest',
    manifestFile,
    path: normalizedSource,
    action,
    cleanedJunctions,
    managed: sharedNames,
  };
}

// ===================== MCP 同步（支持 ${env:XXX} 占位处理） =====================

function syncMcpJson(mcpJsonFile, sharedServers, prevManagedKeys, envExpandMode = 'expand') {
  if (!mcpJsonFile) return { skipped: true, reason: 'no-json-mcp', managed: [] };

  const current = readJsonStrictOrInit(mcpJsonFile, { mcpServers: {} });
  if (
    !current.mcpServers ||
    typeof current.mcpServers !== 'object' ||
    Array.isArray(current.mcpServers)
  ) {
    current.mcpServers = {};
  }

  const nextKeys = Object.keys(sharedServers).sort();
  const nextSet = new Set(nextKeys);
  const removed = [];

  for (const oldKey of Array.isArray(prevManagedKeys) ? prevManagedKeys : []) {
    if (!nextSet.has(oldKey) && Object.prototype.hasOwnProperty.call(current.mcpServers, oldKey)) {
      delete current.mcpServers[oldKey];
      removed.push(oldKey);
    }
  }

  for (const key of nextKeys) {
    const { codex: _codexOnly, ...jsonServerCfg } = sharedServers[key] || {};
    current.mcpServers[key] = transformMcpValueDeep(jsonServerCfg, envExpandMode);
  }

  writeJsonAtomic(mcpJsonFile, current);
  return { file: mcpJsonFile, synced: nextKeys, removed, managed: nextKeys };
}

function tomlEscape(str) {
  return JSON.stringify(String(str));
}

function renderTomlMcpBlock(sharedServers) {
  const keys = Object.keys(sharedServers).sort();
  if (keys.length === 0) return '';
  const lines = [TOML_START];
  for (const key of keys) {
    const cfg = sharedServers[key] || {};
    const safeKey = /^[A-Za-z0-9_-]+$/.test(key) ? key : tomlEscape(key);
    lines.push(`[mcp_servers.${safeKey}]`);
    if (cfg.url) lines.push(`url = ${tomlEscape(transformEnvString(cfg.url, 'expand'))}`);
    if (cfg.command) lines.push(`command = ${tomlEscape(transformEnvString(cfg.command, 'expand'))}`);
    if (Array.isArray(cfg.args)) {
      lines.push(
        `args = [${cfg.args.map((a) => tomlEscape(transformEnvString(a, 'expand'))).join(', ')}]`
      );
    }

    const codexOpts = cfg.codex && typeof cfg.codex === 'object' ? cfg.codex : {};
    const passthroughEnvVars = new Set(
      Array.isArray(codexOpts.env_vars) ? codexOpts.env_vars : []
    );
    const literalEnvEntries = [];

    if (cfg.env && typeof cfg.env === 'object') {
      for (const [ek, ev] of Object.entries(cfg.env)) {
        // 若形式恰好是 "API_KEY": "${env:API_KEY}"，在 Codex 中直接走 env_vars 宿主透传，不把明文写进 config.toml！
        const exactSameVar =
          typeof ev === 'string' && ev.trim() === `\${env:${ek}}`;
        if (exactSameVar) {
          passthroughEnvVars.add(ek);
        } else {
          literalEnvEntries.push([ek, transformEnvString(ev, 'expand')]);
        }
      }
    }

    if (passthroughEnvVars.size > 0) {
      lines.push(
        `env_vars = [${Array.from(passthroughEnvVars)
          .map((v) => tomlEscape(v))
          .join(', ')}]`
      );
    }
    if (typeof codexOpts.startup_timeout_sec === 'number') {
      lines.push(
        `startup_timeout_sec = ${
          Number.isInteger(codexOpts.startup_timeout_sec)
            ? `${codexOpts.startup_timeout_sec}.0`
            : codexOpts.startup_timeout_sec
        }`
      );
    }
    if (typeof codexOpts.tool_timeout_sec === 'number') {
      lines.push(
        `tool_timeout_sec = ${
          Number.isInteger(codexOpts.tool_timeout_sec)
            ? `${codexOpts.tool_timeout_sec}.0`
            : codexOpts.tool_timeout_sec
        }`
      );
    }
    if (literalEnvEntries.length > 0) {
      lines.push(`[mcp_servers.${safeKey}.env]`);
      for (const [ek, ev] of literalEnvEntries) {
        lines.push(`${ek} = ${tomlEscape(ev)}`);
      }
    }
    lines.push('');
  }
  lines.push(TOML_END);
  return lines.join('\r\n');
}

// 托管段外的同名表保留原样，兼容带空白和引号的 TOML 键。
function hasLocalMcp(text,key) {
  const escaped=key.replace(/[.*+?^{}$()|[\]\\]/g,'\\$&');
  const parent="(?:mcp_servers|\"mcp_servers\"|'mcp_servers')";
  const name='(?:'+escaped+'|"'+escaped+'"|\''+escaped+'\')';
  const qualified=new RegExp('^\\s*(?:\\[\\[?\\s*)?'+parent+'\\s*\\.\\s*'+name+'\\s*(?:\\.|\\]|=)');
  const group=new RegExp('^\\s*\\[\\s*'+parent+'\\s*\\]');
  const member=new RegExp('^\\s*'+name+'\\s*(?:\\.|=)');
  let inside=false;
  for (const line of text.split(/\r?\n/)) {
    if (/^\s*\[/.test(line)) inside=group.test(line);
    if (qualified.test(line) || (inside && member.test(line))) return true;
  }
  return false;
}

function writeTextAtomic(filePath, content) {
  ensureDir(path.dirname(filePath));
  const bakPath = `${filePath}.bak`;
  const tmpPath = `${filePath}.tmp.${process.pid}.${Date.now()}`;
  if (fs.existsSync(filePath)) {
    try {
      fs.copyFileSync(filePath, bakPath);
    } catch (_) {}
  }
  fs.writeFileSync(tmpPath, content, 'utf8');
  fs.renameSync(tmpPath, filePath);
}

function syncMcpToml(mcpTomlFile, sharedServers, prevManagedKeys) {
  if (!mcpTomlFile) return { skipped: true, reason: 'no-toml-mcp', managed: [] };

  let text = fs.existsSync(mcpTomlFile) ? fs.readFileSync(mcpTomlFile, 'utf8') : '';
  const nextKeys = Object.keys(sharedServers).sort();
  const nextSet = new Set(nextKeys);
  const removed = (Array.isArray(prevManagedKeys) ? prevManagedKeys : []).filter(
    (k) => !nextSet.has(k)
  );

  const blockRe = new RegExp(
    `(?:\\r?\\n)*${TOML_START.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}[\\s\\S]*?${TOML_END.replace(
      /[.*+?^${}()|[\]\\]/g,
      '\\$&'
    )}\\r?\\n?`,
    'g'
  );
  text = text.replace(blockRe, '\r\n');

  text = text.replace(/(\r?\n){3,}/g, '\r\n\r\n').trimEnd();
  const block = renderTomlMcpBlock(sharedServers);
  const finalText = block ? `${text}\r\n\r\n${block}\r\n` : text ? `${text}\r\n` : '';

  writeTextAtomic(mcpTomlFile, finalText);
  return { file: mcpTomlFile, synced: nextKeys, removed, managed: nextKeys };
}

function cleanLegacyDirs(target, sharedSkills) {
  const cleaned = [];
  const sharedSet = new Set(sharedSkills);
  for (const legacyDir of target.legacySkillDirs || []) {
    if (!fs.existsSync(legacyDir) || isReparsePoint(legacyDir)) continue;
    const entries = fs.readdirSync(legacyDir, { withFileTypes: true });
    for (const entry of entries) {
      const fullPath = path.join(legacyDir, entry.name);
      if (sharedSet.has(entry.name) && tx.exactLink(fullPath,path.join(SHARED_SKILL_DIR,entry.name))) {
        removeLinkOrArchiveRealPath(fullPath, 'legacy-skill');
        cleaned.push(fullPath);
      }
    }

  }
  return cleaned;
}

// ===================== 卸载 / 回滚（任务 3.1） =====================

function restoreLatestBackupsForTarget(key, target) {
  const restored = [];
  if (!fs.existsSync(BACKUP_ROOT)) return restored;
  const batches = fs
    .readdirSync(BACKUP_ROOT, { withFileTypes: true })
    .filter((e) => e.isDirectory() && e.name.startsWith(`${key}_`))
    .map((e) => e.name)
    .sort()
    .reverse(); // 最新备份优先

  const seenItems = new Set();
  for (const batch of batches) {
    const batchDir = path.join(BACKUP_ROOT, batch);
    for (const item of fs.readdirSync(batchDir, { withFileTypes: true })) {
      if (!item.isDirectory()) continue;
      if (seenItems.has(item.name)) continue;
      seenItems.add(item.name);

      let destParent = null;
      let realName = '';
      if (item.name.startsWith('skill_') && target.skillsDir) {
        destParent = target.skillsDir;
        realName = item.name.slice('skill_'.length);
      } else if (item.name.startsWith('plugin_') && target.pluginsDir) {
        destParent = target.pluginsDir;
        realName = item.name.slice('plugin_'.length);
      }
      if (!destParent || !realName) continue;

      const destPath = path.join(destParent, realName);
      if (!fs.existsSync(destPath) && !isReparsePoint(destPath)) {
        ensureDir(destParent);
        fs.cpSync(path.join(batchDir, item.name), destPath, { recursive: true });
        restored.push({ item: realName, from: path.join(batchDir, item.name), to: destPath });
      }
    }
  }
  return restored;
}

function uninstallTarget(key, target, prevManaged, restoreBackup = false) {
  const prev = prevManaged || { skills: [], plugins: [], mcp: [] };
  const result = {
    skillsRemoved: [],
    pluginsRemoved: [],
    mcpRemoved: [],
    restoredBackups: [],
  };

  // 1. 移除托管 Skills（Antigravity 从 skills.json 移除真源路径条目；其他 Agent 移除托管联接）
  if (target.skillsManifestFile && fs.existsSync(target.skillsManifestFile)) {
    const normalizedSource = normalizeManifestPath(prev.manifestSource || SHARED_SKILL_DIR);
    const manifest = readJsonStrictOrInit(target.skillsManifestFile, { entries: [] });
    const beforeLen = Array.isArray(manifest.entries) ? manifest.entries.length : 0;
    manifest.entries = (Array.isArray(manifest.entries) ? manifest.entries : []).filter(
      (e) => !(e && typeof e === 'object' && sameManifestPath(e.path, normalizedSource))
    );
    if (manifest.entries.length !== beforeLen) {
      writeJsonAtomic(target.skillsManifestFile, manifest);
      result.skillsRemoved.push(`manifest:${normalizedSource}`);
    }
  } else if (target.skillsDir && fs.existsSync(target.skillsDir)) {
    const prevSkills = new Set(prev.skills || []);
    for (const entry of fs.readdirSync(target.skillsDir, { withFileTypes: true })) {
      const entryPath = path.join(target.skillsDir, entry.name);
      if (!isReparsePoint(entryPath)) continue;
      if (prevSkills.has(entry.name) && tx.exactLink(entryPath,path.join(SHARED_SKILL_DIR,entry.name))) {
        removeLinkOrArchiveRealPath(entryPath, `uninstall-${key}-skill`);
        result.skillsRemoved.push(entry.name);
      }
    }
  }

  // 2. 移除托管 Plugins（绝不触碰非托管专有插件）
  if (target.pluginsDir && fs.existsSync(target.pluginsDir)) {
    const prevPlugins = new Set(prev.plugins || []);
    for (const entry of fs.readdirSync(target.pluginsDir, { withFileTypes: true })) {
      const entryPath = path.join(target.pluginsDir, entry.name);
      if (!prevPlugins.has(entry.name)) continue;
      if (key === 'antigravity') {
        const marker = !isReparsePoint(entryPath)
          ? readJsonSafe(path.join(entryPath, SHELL_MARKER_FILE), null)
          : null;
        if (
          (marker?.managedBy === 'sync-plugins.cjs' && sameManifestPath(marker.source,path.join(SHARED_PLUGIN_DIR,entry.name))) ||
          (prevPlugins.has(entry.name) && tx.exactLink(entryPath,path.join(SHARED_PLUGIN_DIR,entry.name)))
        ) {
          removeManagedPluginShell(entryPath);
          result.pluginsRemoved.push(entry.name);
        }
      } else if (isReparsePoint(entryPath)) {
        if (prevPlugins.has(entry.name) && tx.exactLink(entryPath,path.join(SHARED_PLUGIN_DIR,entry.name))) {
          removeLinkOrArchiveRealPath(entryPath, `uninstall-${key}-plugin`);
          result.pluginsRemoved.push(entry.name);
        }
      }
    }
  }

  // 3. 移除托管 MCP（传空 sharedServers 即可精确剥离托管项，保留 node_repl 等专有项）
  if (target.mcpJsonFile && fs.existsSync(target.mcpJsonFile)) {
    const mcpRes = syncMcpJson(target.mcpJsonFile, {}, prev.mcp || [], target.envExpandMode);
    result.mcpRemoved = mcpRes.removed || [];
  } else if (target.mcpTomlFile && fs.existsSync(target.mcpTomlFile)) {
    const mcpRes = syncMcpToml(target.mcpTomlFile, {}, prev.mcp || []);
    result.mcpRemoved = mcpRes.removed || [];
  } else if (Array.isArray(target.dshPatchFiles) && target.dshPatchFiles.length > 0) {
    const mcpRes = syncMcpDshCordis(target.dshPatchFiles, {}, prev.mcp || []);
    result.mcpRemoved = mcpRes.removed || [];
  }

  // 4. 可选恢复 _backup 中最近一次备份的同名原目录
  if (restoreBackup) {
    result.restoredBackups = restoreLatestBackupsForTarget(key, target);
  }

  return result;
}

// ===================== 健康自检 --doctor（含版本号对比与环境变量检查） =====================

function commandExistsOnPath(cmd) {
  const pathEnv = process.env.PATH || '';
  const dirs = pathEnv.split(path.delimiter).filter(Boolean);
  const exts = process.platform === 'win32' ? ['', '.exe', '.cmd', '.bat'] : [''];
  for (const d of dirs) {
    for (const ext of exts) {
      if (fs.existsSync(path.join(d, cmd + ext))) return true;
    }
  }
  return false;
}

function extractScriptVersionFromFile(filePath) {
  if (!filePath || !fs.existsSync(filePath)) return null;
  try {
    const content = fs.readFileSync(filePath, 'utf8');
    const m = content.match(/const\s+SCRIPT_VERSION\s*=\s*['"]([^'"]+)['"]/);
    return m ? m[1] : '0.0.0-legacy';
  } catch (_) {
    return null;
  }
}

function compareSemver(a, b) {
  const parse = (v) =>
    String(v || '0.0.0')
      .replace(/-.*$/, '')
      .split('.')
      .map((n) => Number(n) || 0);
  const pa = parse(a);
  const pb = parse(b);
  for (let i = 0; i < 3; i++) {
    if ((pa[i] || 0) !== (pb[i] || 0)) return (pa[i] || 0) - (pb[i] || 0);
  }
  if (String(a).includes('-legacy') && !String(b).includes('-legacy')) return -1;
  if (!String(a).includes('-legacy') && String(b).includes('-legacy')) return 1;
  return 0;
}

function runDoctor() {
  const issues = [];
  const warnings = [];
  const checks = {
    version: SCRIPT_VERSION,
    pluginRoot: PLUGIN_ROOT,
    sharedSkillsCount: 0,
    sharedPluginsCount: 0,
    sharedMcpServers: [],
    mcpEnvPlaceholders: { referencedCount: 0, missingEnvVars: [] },
    scriptVersions: {},
    managedTargets: {},
    errorLogs: {},
  };

  if (!fs.existsSync(PLUGIN_ROOT)) {
    issues.push(`PLUGIN_ROOT does not exist: ${PLUGIN_ROOT}`);
  }

  const skills = listSharedSkills();
  const plugins = listSharedPlugins();
  checks.sharedSkillsCount = skills.length;
  checks.sharedPluginsCount = plugins.length;

  let sharedServers = {};
  try {
    sharedServers = readSharedMcpStrict(SHARED_MCP_FILE);
    checks.sharedMcpServers = Object.keys(sharedServers).sort();
  } catch (err) {
    issues.push(err.message);
  }

  // 任务 3.3：检查 ${env:XXX} 环境变量是否缺失
  const envCheck = inspectMcpEnvPlaceholders(sharedServers);
  checks.mcpEnvPlaceholders = {
    referencedCount: envCheck.referenced.length,
    missingEnvVars: envCheck.missing,
  };
  for (const miss of envCheck.missing) {
    warnings.push(
      `MCP "${miss.server}" references \${env:${miss.envVar}} in "${miss.field}", but environment variable "${miss.envVar}" is not set`
    );
  }

  // 检查每个 MCP 的 command / 本地脚本路径是否真实存在
  for (const [name, cfg] of Object.entries(sharedServers)) {
    if (!cfg || typeof cfg !== 'object') {
      issues.push(`MCP "${name}" config is not an object`);
      continue;
    }
    if (!cfg.command && !cfg.url) {
      issues.push(`MCP "${name}" has neither "command" nor "url"`);
    }
    if (cfg.command) {
      const cmdExpanded = transformEnvString(cfg.command, 'expand');
      if (!cmdExpanded.includes('${env:')) {
        const isPath =
          cmdExpanded.includes('\\') || cmdExpanded.includes('/') || path.isAbsolute(cmdExpanded);
        if (isPath) {
          if (!fs.existsSync(cmdExpanded)) {
            issues.push(`MCP "${name}" command binary missing: ${cmdExpanded}`);
          }
        } else if (!commandExistsOnPath(cmdExpanded)) {
          issues.push(`MCP "${name}" command not found on PATH: ${cmdExpanded}`);
        }
      }
    }
    if (Array.isArray(cfg.args)) {
      for (const arg of cfg.args) {
        const argExpanded = transformEnvString(arg, 'expand');
        if (
          typeof argExpanded === 'string' &&
          !argExpanded.includes('${env:') &&
          /^[A-Za-z]:[\\/]/.test(argExpanded) &&
          !fs.existsSync(argExpanded)
        ) {
          issues.push(`MCP "${name}" arg file missing: ${argExpanded}`);
        }
      }
    }
  }

  // 任务 3.7 (v3.0)：检查线上部署的统一引擎脚本版本是否落后于技能模板
  const projectToolsDir =
    path.join(process.env.AWO_PROJECT_ROOT || path.join((path.basename(__dirname) === '_tools' ? path.resolve(__dirname, '../..') : path.join(require('node:os').homedir(), 'AgentHub')), 'Project'), '_tools');
  const templateDir = path.join(SHARED_SKILL_DIR, 'agent-hub', 'templates');
  const versionPairs = [
    {
      name: 'sync-plugins',
      templatePath: path.join(templateDir, 'sync-plugins-template.cjs'),
      livePath: path.join(TOOLS_DIR, 'sync-plugins.cjs'),
    },
    {
      name: 'unified-sync-session',
      templatePath: path.join(templateDir, 'sync-session-template.cjs'),
      livePath: path.join(projectToolsDir, 'sync-session.cjs'),
    },
    {
      name: 'unified-sync-projects',
      templatePath: path.join(templateDir, 'sync-projects-template.cjs'),
      livePath: path.join(projectToolsDir, 'sync-projects.cjs'),
    },
    {
      name: 'unified-export-project',
      templatePath: path.join(templateDir, 'export-project.cjs'),
      livePath: path.join(projectToolsDir, 'export-project.cjs'),
    },
  ];
  for (const pair of versionPairs) {
    const tplVer = extractScriptVersionFromFile(pair.templatePath);
    const liveVer = extractScriptVersionFromFile(pair.livePath);
    checks.scriptVersions[pair.name] = {
      templateVersion: tplVer,
      liveVersion: liveVer,
      livePath: pair.livePath,
    };
    if (tplVer && !liveVer) {
      warnings.push(`Live script not deployed yet (${pair.name}): ${pair.livePath}`);
    } else if (tplVer && liveVer && compareSemver(liveVer, tplVer) < 0) {
      issues.push(
        `Live script outdated (${pair.name}): live=${liveVer} < template=${tplVer} (${pair.livePath})`
      );
    }
  }

  // 检查托管状态文件与已托管各端健康度
  let state = {};
  try {
    state = readJsonStrictOrInit(STATE_FILE, {});
  } catch (err) {
    issues.push(err.message);
  }

  for (const [key, managedInfo] of Object.entries(state)) {
    const target = TARGETS[key];
    if (!target || managedInfo?.paused === true) continue;
    const tReport = {
      skillsMode: target.skillsManifestFile ? 'manifest' : 'junction',
      pluginsMode: key === 'antigravity' ? 'shell' : target.pluginsDir ? 'junction' : 'none',
      brokenSkills: [],
      brokenPlugins: [],
      staleJunctions: [],
      mcpConfigOk: true,
    };

    if (target.skillsManifestFile) {
      const activeRoot = managedInfo.manifestSource || SHARED_SKILL_DIR;
      const activeRootOk = fs.lstatSync(activeRoot, { throwIfNoEntry: false })?.isDirectory() && !isReparsePoint(activeRoot);
      if (!activeRootOk) {
        issues.push(`[${key}] skills manifest source directory missing or invalid: ${activeRoot}`);
      }
      try {
        const m = readJsonStrictOrInit(target.skillsManifestFile, null);
        const entries = m && Array.isArray(m.entries) ? m.entries : [];
        const hasSource = entries.some((e) => e && sameManifestPath(e.path, activeRoot));
        if (!hasSource) {
          issues.push(
            `[${key}] skills manifest missing shared skill path: ${target.skillsManifestFile}`
          );
        }
      } catch (err) {
        issues.push(`[${key}] ${err.message}`);
      }
      for (const sName of managedInfo.skills || []) {
        const srcPath = path.join(SHARED_SKILL_DIR, sName);
        const viewPath = path.join(activeRoot, sName);
        if (!fs.existsSync(path.join(srcPath, 'SKILL.md')) || !activeRootOk || !fs.existsSync(path.join(viewPath, 'SKILL.md'))) {
          tReport.brokenSkills.push(sName);
          issues.push(`[${key}] Managed shared skill missing SKILL.md in source or active manifest view: ${viewPath}`);
        }
      }
      if (target.skillsDir && fs.existsSync(target.skillsDir)) {
        for (const entry of fs.readdirSync(target.skillsDir, { withFileTypes: true })) {
          const entryPath = path.join(target.skillsDir, entry.name);
          if (!isReparsePoint(entryPath)) continue;
          tReport.staleJunctions.push(entryPath);
          issues.push(
            `[${key}] Stale junction in skillsDir (ignored by Antigravity on Windows): ${entryPath}`
          );
        }
      }
    } else {
      for (const sName of managedInfo.skills || []) {
        const linkPath = path.join(target.skillsDir, sName);
        if (!tx.exactLink(linkPath,path.join(SHARED_SKILL_DIR,sName)) || !fs.existsSync(path.join(linkPath,'SKILL.md'))) {
          tReport.brokenSkills.push(sName);
          issues.push(`[${key}] Managed skill link broken or missing SKILL.md: ${linkPath}`);
        }
      }
    }
    if (target.pluginsDir) {
      for (const pName of managedInfo.plugins || []) {
        const linkPath = path.join(target.pluginsDir, pName);
        if (!fs.existsSync(linkPath) || (key!=='antigravity' && !tx.exactLink(linkPath,path.join(SHARED_PLUGIN_DIR,pName)))) {
          tReport.brokenPlugins.push(pName);
          issues.push(`[${key}] Managed plugin link broken: ${linkPath}`);
        } else if (key === 'antigravity' && isReparsePoint(linkPath)) {
          tReport.staleJunctions.push(linkPath);
          issues.push(
            `[${key}] Top-level plugin junction ignored by Antigravity on Windows: ${linkPath}`
          );
        }
      }
    }
    if (target.mcpJsonFile && fs.existsSync(target.mcpJsonFile)) {
      try {
        readJsonStrictOrInit(target.mcpJsonFile, { mcpServers: {} });
      } catch (err) {
        tReport.mcpConfigOk = false;
        issues.push(`[${key}] ${err.message}`);
      }
    }
    if (target.mcpTomlFile && fs.existsSync(target.mcpTomlFile)) {
      const tomlRaw = fs.readFileSync(target.mcpTomlFile, 'utf8');
      if ((managedInfo.mcp || []).length > 0 && !tomlRaw.includes(TOML_START)) {
        tReport.mcpConfigOk = false;
        issues.push(`[${key}] Managed TOML block missing in: ${target.mcpTomlFile}`);
      }
    }
    checks.managedTargets[key] = tReport;
  }

  // 检查同步错误日志（v3.0 统一 Project\_tools\sync-error.log）
  const logCandidates = {
    pluginSyncErrorLog: ERROR_LOG,
    unifiedSessionSyncErrorLog: path.join(projectToolsDir, 'sync-error.log'),
  };
  for (const [label, logPath] of Object.entries(logCandidates)) {
    if (fs.existsSync(logPath) && fs.statSync(logPath).size > 0) {
      const lastWrite=fs.statSync(logPath).mtime.toISOString();
      checks.errorLogs[label]={status:'recorded',lastWrite,path:logPath};
      warnings.push('有历史错误记录 '+label+'，最后写入 '+lastWrite);
    } else {
      checks.errorLogs[label] = 'clean';
    }
  }

  const healthy = issues.length === 0;
  return { healthy, checks, warnings, issues };
}

// ===================== CLI 参数解析与主入口 =====================

function renderDshCordisMcpBlock(sharedServers) {
  const keys = Object.keys(sharedServers).sort();
  if (keys.length === 0) return '';
  const lines = [DSH_YAML_START, '- insert:'];
  for (const key of keys) {
    const cfg = sharedServers[key] || {};
    const safeServerName = key.replace(/[^A-Za-z0-9_-]/g, '_');
    const rowId = `awo-mcp-${safeServerName}`;
    lines.push(`    - id: ${JSON.stringify(rowId)}`);
    lines.push(`      name: "@deepseek-ai/dsh-mcp-client"`);
    lines.push(`      config:`);
    if (cfg.url) {
      lines.push(`        transport: "streamable-http"`);
      lines.push(`        serverName: ${JSON.stringify(safeServerName)}`);
      lines.push(`        url: ${JSON.stringify(transformEnvString(cfg.url, 'expand'))}`);
      if (cfg.headers && typeof cfg.headers === 'object' && Object.keys(cfg.headers).length > 0) {
        lines.push(`        headers:`);
        for (const [hk, hv] of Object.entries(cfg.headers)) {
          lines.push(
            `          ${JSON.stringify(hk)}: ${JSON.stringify(transformEnvString(hv, 'expand'))}`
          );
        }
      }
    } else if (cfg.command) {
      lines.push(`        transport: "stdio"`);
      lines.push(`        serverName: ${JSON.stringify(safeServerName)}`);
      lines.push(`        command: ${JSON.stringify(transformEnvString(cfg.command, 'expand'))}`);
      if (Array.isArray(cfg.args) && cfg.args.length > 0) {
        lines.push(
          `        args: [${cfg.args
            .map((a) => JSON.stringify(transformEnvString(a, 'expand')))
            .join(', ')}]`
        );
      }
      if (cfg.env && typeof cfg.env === 'object' && Object.keys(cfg.env).length > 0) {
        lines.push(`        env:`);
        for (const [ek, ev] of Object.entries(cfg.env)) {
          lines.push(
            `          ${JSON.stringify(ek)}: ${JSON.stringify(transformEnvString(ev, 'expand'))}`
          );
        }
      }
    }
  }
  lines.push(DSH_YAML_END);
  return lines.join('\n');
}

function syncMcpDshCordis(patchFiles, sharedServers, prevManagedKeys) {
  if (!Array.isArray(patchFiles) || patchFiles.length === 0) {
    return { skipped: true, reason: 'no-dsh-patch', managed: [] };
  }
  const nextKeys = Object.keys(sharedServers).sort();
  const nextSet = new Set(nextKeys);
  const removed = (Array.isArray(prevManagedKeys) ? prevManagedKeys : []).filter(
    (k) => !nextSet.has(k)
  );
  const blockRe = new RegExp(
    `(?:\\r?\\n)*${DSH_YAML_START.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}[\\s\\S]*?${DSH_YAML_END.replace(
      /[.*+?^${}()|[\]\\]/g,
      '\\$&'
    )}\\r?\\n?`,
    'g'
  );
  const block = renderDshCordisMcpBlock(sharedServers);
  const updatedFiles = [];

  for (const pf of patchFiles) {
    if (!fs.existsSync(path.dirname(pf))) continue;
    let text = fs.existsSync(pf) ? fs.readFileSync(pf, 'utf8') : '';
    text = text.replace(blockRe, '\n').trimEnd();
    if (!text) text = '[]';
    // 若原文件为顶层空数组 `[]`，追加托管块前转为空基底，保证顶层仍是合法 YAML 数组！
    if (text.trim() === '[]' && block) {
      text = block + '\n';
    } else {
      text = block ? `${text}\n\n${block}\n` : `${text}\n`;
    }
    writeTextAtomic(pf, text);
    updatedFiles.push(pf);
  }

  return { files: updatedFiles, synced: nextKeys, removed, managed: nextKeys };
}


function loadEnabledAgentsFromAwoConfig() {
  const projRoot = process.env.AWO_PROJECT_ROOT || path.join((path.basename(__dirname) === '_tools' ? path.resolve(__dirname, '../..') : path.join(require('node:os').homedir(), 'AgentHub')), 'Project');
  const cfgPath = process.env.AWO_CONFIG_FILE || path.join(projRoot, '_tools', 'awo-config.json');
  if (fs.existsSync(cfgPath)) {
    const parsed = readAgentConfig([cfgPath]);
    if (parsed.invalidConfig)
      throw Error('启用名单无效，已停止自动分发');
    if (Array.isArray(parsed.enabledAgents)) return parsed.enabledAgents.map(normalizeTargetKeyAlias);
  } else if (process.argv.includes('--hook')) return [];
  return ['antigravity', 'codex', 'claude', 'deepseekharness'];
}

function parseArgs() {
  const args = process.argv.slice(2);
  let targetNames = ['enabled'];
  let cleanLegacy = false;
  let hookMode = false;
  let doctorMode = false;
  let uninstallMode = false;
  let restoreBackup = false;
  let versionMode = false;

  const seen=new Set();
  for (let i = 0; i < args.length; i++) {
    if(seen.has(args[i])) throw Error('重复参数，未执行同步');
    seen.add(args[i]);
    if (args[i] === '--target' && args[i + 1] && !args[i+1].startsWith('-')) {
      targetNames = args[i + 1]
        .split(',')
        .map(normalizeTargetKeyAlias)
        .filter(Boolean);
      i++;
    } else if (args[i] === '--clean-legacy') {
      cleanLegacy = true;
    } else if (args[i] === '--hook') {
      hookMode = true;
    } else if (args[i] === '--doctor') {
      doctorMode = true;
    } else if (args[i] === '--uninstall') {
      uninstallMode = true;
    } else if (args[i] === '--restore-backup') {
      restoreBackup = true;
    } else if (args[i] === '--version') {
      versionMode = true;
    } else if (args[i]==='--rollback' && args[i+1] && !args[i+1].startsWith('-')) {
      i++;
    } else if (!['--adopt','--history','--apply','--dry-run'].includes(args[i])) {
      throw Error('未知或不完整参数，未执行同步。预览请使用 --dry-run');
    }
  }
  if (!targetNames.length || targetNames.some(k=>!['enabled','all'].includes(k)&&!Object.hasOwn(TARGETS,k)) ||
      (targetNames.length>1 && targetNames.some(k=>['enabled','all'].includes(k))) ||
      (seen.has('--apply') && !seen.has('--rollback')) || (restoreBackup && !uninstallMode) ||
      (seen.has('--adopt') && (hookMode||uninstallMode||seen.has('--dry-run'))) ||
      (hookMode && (cleanLegacy||uninstallMode||seen.has('--rollback'))))
    throw Error('目标或参数组合无效，未执行同步');
  const grouped = targetNames.some(n=>n==='enabled'||n==='all');
  if (targetNames.includes('enabled')) {
    const enabled = loadEnabledAgentsFromAwoConfig();
    targetNames = enabled.filter((k) => TARGETS[k] && fs.existsSync(TARGETS[k].detectDir));
  } else if (targetNames.includes('all')) {
    targetNames = Object.keys(TARGETS).filter((k) => fs.existsSync(TARGETS[k].detectDir));
  }
  if (hookMode) {
    const enabled = loadEnabledAgentsFromAwoConfig();
    targetNames = targetNames.filter(k=>enabled.includes(k) && Object.hasOwn(TARGETS,k) && fs.existsSync(TARGETS[k].detectDir));
  }
  return {
    targetNames, grouped,
    cleanLegacy,
    hookMode,
    doctorMode,
    uninstallMode,
    restoreBackup,
    versionMode,
  };
}

// 名称列表按客户端排除，缺省不改变分发范围。错误配置必须中止。
function distribution(key) {
  const file = path.join(TOOLS_DIR,'distribution.json');
  const all = readJsonStrictOrInit(file,{});
  for (const [id, rules] of Object.entries(all)) {
    if (!Object.hasOwn(TARGETS,id) || !rules || typeof rules !== 'object' || Array.isArray(rules))
      throw Error('分发目标配置错误');
    for (const [kind,list] of Object.entries(rules)) {
      if (!['skills','plugins','mcp'].includes(kind) || !Array.isArray(list) ||
          !list.every(n=>typeof n === 'string' && n.trim() && !/[\\/]/.test(n)))
        throw Error('排除清单无效');
    }
  }
  const rules = all[key] || {};
  const allowed = (kind,name) => !rules[kind]?.includes(name);
  return {
    sharedSkills:listSharedSkills().filter(n=>allowed('skills',n)),
    sharedPlugins:listSharedPlugins().filter(n=>allowed('plugins',n)),
    sharedServers:Object.fromEntries(Object.entries(readSharedMcpStrict(SHARED_MCP_FILE))
      .filter(([n])=>allowed('mcp',n))),
    filtered:Boolean(rules.skills?.length),
  };
}

function normalizeDshCordisMcpBlock(text) {
  if (!text) return '';
  const src = String(text).replace(/\r\n/g, '\n');
  let out = '';
  let inQuote = false;
  for (let i = 0; i < src.length; i++) {
    const ch = src[i];
    if (!inQuote) {
      if (ch === '"') inQuote = true;
      out += ch;
      continue;
    }
    if (ch === '\\') {
      if (src[i + 1] === '\n') {
        i += 1;
        while (src[i + 1] === ' ' || src[i + 1] === '\t') i += 1;
        continue;
      }
      if (i + 1 < src.length) {
        out += ch + src[i + 1];
        i += 1;
        continue;
      }
    }
    if (ch === '\n') {
      while (src[i + 1] === ' ' || src[i + 1] === '\t') i += 1;
      out += ' ';
      continue;
    }
    if (ch === '"') inQuote = false;
    out += ch;
  }
  out = out.replace(/^([ \t]*args:)[ \t]*\n?[ \t]*\[([\s\S]*?)\]/gm, (_m, head, body) => {
    const items = [];
    let cur = '';
    let q = false;
    for (let i = 0; i < body.length; i++) {
      const ch = body[i];
      if (q) {
        cur += ch;
        if (ch === '\\' && i + 1 < body.length) { cur += body[++i]; continue; }
        if (ch === '"') q = false;
      } else {
        if (ch === '"') { q = true; cur += ch; }
        else if (ch === ',') { if (cur.trim()) items.push(cur.trim()); cur = ''; }
        else if (!/\s/.test(ch)) cur += ch;
      }
    }
    if (cur.trim()) items.push(cur.trim());
    return `${head} [${items.join(', ')}]`;
  });
  return out
    .split('\n')
    .map((line) => line.replace(/[ \t]+$/, ''))
    .filter((line) => line.length > 0)
    .join('\n');
}

function digest(value) {
  const canonical = (_,v) => v && typeof v === 'object' && !Array.isArray(v)
    ? Object.fromEntries(Object.keys(v).sort().map(k=>[k,v[k]])) : v;
  return require('node:crypto').createHash('sha256').update(JSON.stringify(value,canonical)).digest('hex');
}

// 托管区按整体比较。任何本地分歧都暂停该端 MCP 写入，避免破坏手工修改。
function mcpPlan(target, servers, prev = {}) {
  const keys = Object.keys(servers).sort();
  const before = prev.mcp || [];
  const names = [...new Set([...keys,...before])].sort();
  let local, expected, collision = false, absent = false;
  if (target.mcpJsonFile) {
    const data = readJsonStrictOrInit(target.mcpJsonFile,{});
    const current = data.mcpServers === undefined ? {} : data.mcpServers;
    if (!current || Array.isArray(current) || typeof current !== 'object') throw Error('MCP 配置形态异常');
    local = Object.fromEntries(names.filter(k=>Object.hasOwn(current,k)).map(k=>[k,current[k]]));
    expected = Object.fromEntries(keys.map(k=>{
      const {codex,...cfg} = servers[k];
      return [k,transformMcpValueDeep(cfg,target.envExpandMode)];
    }));
    collision = keys.some(k=>!before.includes(k) && Object.hasOwn(current,k));
    absent = !Object.keys(local).length;
  } else {
    const toml = Boolean(target.mcpTomlFile);
    const file = target.mcpTomlFile || target.dshPatchFiles[0];
    const text = fs.existsSync(file) ? fs.readFileSync(file,'utf8').replace(/\r\n/g,'\n') : '';
    const start = toml ? TOML_START : DSH_YAML_START;
    const end = toml ? TOML_END : DSH_YAML_END;
    const a = text.indexOf(start), b = text.indexOf(end);
    if ((a < 0) !== (b < 0) || b < a || a !== text.lastIndexOf(start) || b !== text.lastIndexOf(end))
      collision = true;
    local = a < 0 ? '' : text.slice(a,b+end.length);
    const rest = text.replace(local,'');
    expected = (toml ? renderTomlMcpBlock(servers) : renderDshCordisMcpBlock(servers)).replace(/\r\n/g,'\n');
    absent = !local;
    if (!toml) {
      local = normalizeDshCordisMcpBlock(local);
      expected = normalizeDshCordisMcpBlock(expected);
    }
    if (toml) collision ||= names.some(k=>hasLocalMcp(rest,k));
    else collision ||= names.some(k=>rest.includes('awo-mcp-'+k.replace(/[^A-Za-z0-9_-]/g,'_')));
  }
  const base = prev.mcpDigest;
  const actual = digest(local), desired = digest(expected);
  const conflict = collision || (actual !== desired && (base ? actual !== base : !(absent && !before.length)));
  const status = collision ? 'unmanaged-collision' : conflict
    ? (!base ? 'unverified' : desired === base ? 'local-change' : 'both-changed')
    : actual === desired ? 'aligned' : 'update';
  return {status,conflict,desired,actual};
}

// 反重力只认真实一级目录。筛选时生成专属只读来源视图，绝不改动公共库。
function computeSkillsFastFingerprint(sharedSkills) {
  const hash = require('node:crypto').createHash('sha256');
  hash.update(JSON.stringify([...sharedSkills].sort()));
  function walk(dir, rel) {
    for (const e of fs.readdirSync(dir,{withFileTypes:true}).sort((a,b)=>a.name.localeCompare(b.name))) {
      const file = path.join(dir,e.name);
      if (e.isSymbolicLink() || e.name === '.git') continue;
      if (e.isDirectory()) walk(file,path.join(rel,e.name));
      else if (e.isFile()) {
        const st = fs.statSync(file);
        hash.update(JSON.stringify([rel,e.name,st.size,Math.trunc(st.mtimeMs)]));
        // 顶层 SKILL.md 体积小，始终参与内容哈希，防同秒同长改写漏检。
        if (e.name === 'SKILL.md' && !rel.includes(path.sep)) hash.update(fs.readFileSync(file));
      }
    }
  }
  for (const n of [...sharedSkills].sort()) walk(path.join(SHARED_SKILL_DIR,n),n);
  return hash.digest('hex');
}

function manifestSource(selected,prev,target) {
  const folder = path.join(TOOLS_DIR,'filtered-skills');
  let source = SHARED_SKILL_DIR;
  let fingerprint;
  if (selected.filtered) {
    ensureDir(folder);
    if (isReparsePoint(folder)) throw Error('筛选目录不可为联接');
    fingerprint = computeSkillsFastFingerprint(selected.sharedSkills);
    const prevList = Array.isArray(prev?.skills) ? [...prev.skills].sort() : [];
    const curList = [...selected.sharedSkills].sort();
    const sameSkills = prevList.length === curList.length && prevList.every((v,i)=>v===curList[i]);
    const prevSrc = typeof prev?.manifestSource === 'string' ? prev.manifestSource : '';
    if (
      sameSkills &&
      prev?.manifestFingerprint === fingerprint &&
      prevSrc &&
      path.dirname(prevSrc) === folder &&
      /^[0-9a-f]{64}$/.test(path.basename(prevSrc)) &&
      !isReparsePoint(prevSrc) &&
      fs.lstatSync(prevSrc,{throwIfNoEntry:false})?.isDirectory()
    ) {
      return { source: prevSrc, fingerprint };
    }
    const hash = require('node:crypto').createHash('sha256');
    function scan(dir,rel) {
      for (const e of fs.readdirSync(dir,{withFileTypes:true}).sort((a,b)=>a.name.localeCompare(b.name))) {
        const file = path.join(dir,e.name);
        if (e.isSymbolicLink() || e.name === '.git') continue;
        if (e.isDirectory()) scan(file,path.join(rel,e.name));
        else if (e.isFile()) hash.update(JSON.stringify([rel,e.name,fs.statSync(file).size])).update(fs.readFileSync(file));
      }
    }
    for (const n of selected.sharedSkills) scan(path.join(SHARED_SKILL_DIR,n),n);
    source = path.join(folder,hash.digest('hex'));
    if (isReparsePoint(source)) throw Error('筛选视图异常');
    if (!fs.existsSync(source)) {
      const stage = fs.mkdtempSync(path.join(folder,'stage-'));
      for (const n of selected.sharedSkills)
        fs.cpSync(path.join(SHARED_SKILL_DIR,n),path.join(stage,n),{recursive:true,
          filter:f=>path.basename(f)!=='.git' && !isReparsePoint(f)});
      fs.renameSync(stage,source);
    }
  }
  return { source, fingerprint };
}

function rebuildFilteredViewIfMissing(targetSource, skillNames) {
  const folder = path.join(TOOLS_DIR, 'filtered-skills');
  if (!targetSource || typeof targetSource !== 'string') return false;
  if (path.resolve(path.dirname(targetSource)).toLowerCase() !== path.resolve(folder).toLowerCase()) return false;
  if (!/^[0-9a-f]{64}$/.test(path.basename(targetSource))) return false;
  if (fs.existsSync(targetSource)) return false;
  if (!Array.isArray(skillNames) || !skillNames.every(n => typeof n === 'string' && n && fs.lstatSync(path.join(SHARED_SKILL_DIR, n), { throwIfNoEntry: false })?.isDirectory())) {
    return false;
  }
  ensureDir(folder);
  if (isReparsePoint(folder)) throw Error('筛选目录不可为联接');
  const stage = fs.mkdtempSync(path.join(folder, 'stage-'));
  for (const n of skillNames) {
    fs.cpSync(path.join(SHARED_SKILL_DIR, n), path.join(stage, n), {
      recursive: true,
      filter: f => path.basename(f) !== '.git' && !isReparsePoint(f),
    });
  }
  fs.renameSync(stage, targetSource);
  return true;
}

function cleanupStaleFilteredSkills(state, home = HOME, keepRecentBatches = 3) {
  const folder = path.join(TOOLS_DIR,'filtered-skills');
  if (!fs.existsSync(folder) || isReparsePoint(folder)) return [];
  const keep = new Set();
  for (const entry of Object.values(state || {})) {
    if (entry && typeof entry.manifestSource === 'string') {
      keep.add(path.resolve(entry.manifestSource).toLowerCase());
    }
  }
  // 保留最近若干条可回滚批次引用的历史视图，防止 --rollback 指向已被清理的路径。
  try {
    const doneBatches = tx.history(home).filter(b => b && b.status === 'done').slice(0, keepRecentBatches);
    for (const item of doneBatches) {
      const detail = tx.history(home, item.id)[0];
      const prevSrc = detail?.previous?.manifestSource;
      if (typeof prevSrc === 'string' && prevSrc) {
        keep.add(path.resolve(prevSrc).toLowerCase());
      }
    }
  } catch (_) {}
  const removed = [];
  for (const e of fs.readdirSync(folder,{withFileTypes:true})) {
    if (!e.isDirectory() || !/^[0-9a-f]{64}$/.test(e.name)) continue;
    const full = path.join(folder,e.name);
    if (isReparsePoint(full)) continue;
    if (keep.has(path.resolve(full).toLowerCase())) continue;
    try {
      fs.rmSync(full,{recursive:true,force:true});
      removed.push(e.name);
    } catch (_) {}
  }
  return removed;
}

function previewSync(targetNames,grouped) {
  const state = readJsonStrictOrInit(STATE_FILE, {});

  const targets = {};
  for (const key of targetNames) {
    if (!Object.hasOwn(TARGETS, key)) throw Error('未知客户端 ' + key);
    if (grouped && state[key]?.paused) { targets[key] = {paused:true,skipped:true}; continue; }
    const target = TARGETS[key];
    const selected = distribution(key);
    const names = {skills:selected.sharedSkills,plugins:selected.sharedPlugins,mcp:Object.keys(selected.sharedServers)};
    const plan = {};
    for (const [kind, current] of Object.entries(names)) {
      if (kind === 'plugins' && !target.pluginsDir) { plan[kind] = {skipped:true}; continue; }
      const old = state[key]?.[kind] ?? [];
      if (!Array.isArray(old)) throw Error('托管清单异常');
      plan[kind] = {
        add: current.filter(n => !old.includes(n)),
        retained: current.filter(n => old.includes(n)),
        remove: old.filter(n => !current.includes(n)),
      };
      if (kind !== 'mcp') {
        const dir = kind === 'skills' ? target.skillsDir : target.pluginsDir;
        const source = kind === 'skills' ? SHARED_SKILL_DIR : SHARED_PLUGIN_DIR;
        plan[kind].linkConflicts = [...new Set([...current,...old])].filter(n => {
          const f = path.join(dir,n);
          return isReparsePoint(f) && !tx.exactLink(f,path.join(source,n));
        });
        plan[kind].occupied = current.filter(n => {
          const st = dir && fs.lstatSync(path.join(dir, n), {throwIfNoEntry:false});
          return st && !st.isSymbolicLink();
        });
      }
    }
    const {conflict,status} = mcpPlan(target,selected.sharedServers,state[key]);
    Object.assign(plan.mcp,{conflict,status});
    plan.blocked=conflict;
    try {
      tx.plan(target,state[key]||{},selected,false,false,false,[SHARED_SKILL_DIR,SHARED_PLUGIN_DIR,[]],
        SHELL_MARKER_FILE,status!=='aligned',false);
      if(target.skillsManifestFile&&!Array.isArray(readJsonStrictOrInit(target.skillsManifestFile,{entries:[]}).entries))
        throw Error('清单异常');
    } catch (err) {plan.blocked=true;plan.review=err.review||'请核对同名实体、清单和联接';}
    targets[key] = plan;
  }
  return {dryRun:true, scope:'托管名称差异及 MCP 内容状态。occupied 表示同名实体，含托管外壳。', targets};
}

function main() {
  let options;
  try { options = parseArgs(); }
  catch (e) {
    if (!process.argv.includes('--hook')) throw e;
    logError(new Error('配置读取失败，停止自动同步'),'HOOK_CONFIG');
    process.stdout.write('{}\n');
    return;
  }
  const {
    targetNames,grouped,
    cleanLegacy,
    hookMode,
    doctorMode,
    uninstallMode,
    restoreBackup,
    versionMode,
  } = options;
  if (hookMode && !targetNames.length) { process.stdout.write('{}\n'); return; }

  if (process.argv.includes('--dry-run')) {
    if (uninstallMode || restoreBackup || cleanLegacy || hookMode || doctorMode || versionMode)
      throw Error('预览仅支持常规同步与 --target');
    console.log(JSON.stringify(previewSync(targetNames,grouped), null, 2));
    return;
  }
  if (versionMode) {
    console.log(SCRIPT_VERSION);
    return;
  }

  if (doctorMode) {
    const result = runDoctor();
    console.log(JSON.stringify(result, null, 2));
    process.exitCode = result.healthy ? 0 : 1;
    return;
  }

  const args=process.argv.slice(2);
  if(args.includes('--history') || args.includes('--rollback')) {
    if(args.length===1 && args[0]==='--history') return console.log(JSON.stringify(tx.history(HOME)));
    if(args[0]!=='--rollback'||!(args.length===2||args.length===3&&args[2]==='--apply')) throw Error('批次参数错误');
    const run=()=>{
      const state=readJsonStrictOrInit(STATE_FILE,{});
      return tx.rollback(HOME,args[1],TARGETS,state,args.length===3,(key,value)=>{
        if(value?.manifestSource && Array.isArray(value.skills)) {
          rebuildFilteredViewIfMissing(value.manifestSource, value.skills);
        }
        if(value==null) delete state[key];else state[key]=value;
        writeJsonAtomic(STATE_FILE,state);
      });
    };
    return console.log(JSON.stringify(args.length===3?withFileLock(LOCK_FILE,run):run()));
  }
  const report = {};
  try {
    withFileLock(LOCK_FILE, () => {
      const state = readStateJsonStrict(STATE_FILE, {});
      const history=tx.history(HOME);
      for(const key of new Set(targetNames)){
        const prior=state[key],prev=prior||{skills:[],plugins:[],mcp:[]};
        // 卸载后只有手工点名单端同步才重新接入，旧 Hook 和分组同步均不能复装。
        if (prior?.paused && (hookMode || grouped || uninstallMode)) {
          report[key]={paused:true,skipped:true};
          continue;
        }
        let batch,committed=false;
        try {
          if(!Object.hasOwn(TARGETS,key))throw Error('未知客户端');
          const target=TARGETS[key];
          if(history.some(b=>b.key===key&&['pending','needs-review'].includes(b.status)))
            throw Error('上次同步未完成');
          const selected=uninstallMode?{sharedSkills:[],sharedPlugins:[],sharedServers:{}}:distribution(key);
          const comparison=mcpPlan(target,selected.sharedServers,prev);
          if(comparison.conflict) {
            report[key]={skipped:true,mcp:{conflict:true,status:comparison.status}};
            continue;
          }
          if(target.skillsManifestFile){
            const manifest=readJsonStrictOrInit(target.skillsManifestFile,{entries:[]});
            if(!Array.isArray(manifest.entries))throw Error('清单异常');
          }
          const extras=[];
          if(uninstallMode&&restoreBackup&&fs.existsSync(BACKUP_ROOT)){
            for(const b of fs.readdirSync(BACKUP_ROOT,{withFileTypes:true}))if(b.isDirectory()&&b.name.startsWith(key+'_')){
              for(const n of fs.readdirSync(path.join(BACKUP_ROOT,b.name))) {
                const d=n.startsWith('skill_')?target.skillsDir:n.startsWith('plugin_')?target.pluginsDir:null;
                if(d)extras.push(path.join(d,n.slice(n.indexOf('_')+1)));
              }
            }
          }
          const paths=tx.plan(target,prev,selected,cleanLegacy,restoreBackup,uninstallMode,
            [SHARED_SKILL_DIR,SHARED_PLUGIN_DIR,extras],SHELL_MARKER_FILE,
            uninstallMode||comparison.status!=='aligned',!hookMode&&args.includes('--adopt'));
          batch=tx.begin(HOME,key,target,paths,prior,uninstallMode?'uninstall':'sync');
          let next=null;
          if(uninstallMode){
            report[key]=prior ? uninstallTarget(key,target,prior,restoreBackup) : {skipped:true};
            next={paused:true,skills:[],plugins:[],mcp:[]};
          }else{
            const {sharedSkills, sharedPlugins, sharedServers} = selected;
            const manifestInfo = target.skillsManifestFile ? manifestSource(selected,prev,target) : { source: SHARED_SKILL_DIR, fingerprint: undefined };
            const source = manifestInfo.source;
            const skillRes = target.skillsManifestFile
              ? syncManifestCollection({
                  sourceRoot: source,
                  previousSource: prev.manifestSource || SHARED_SKILL_DIR,
                  manifestFile: target.skillsManifestFile,
                  cleanupDir: target.skillsDir,
                  sharedNames: sharedSkills,
                  prevManagedNames: prev.skills,
                })
              : syncLinkedCollection({
                  sourceRoot: SHARED_SKILL_DIR,
                  targetDir: target.skillsDir,
                  sharedNames: sharedSkills,
                  prevManagedNames: prev.skills,
                  targetKey: key,
                  kind: 'skill',
                });

            const pluginRes =
              key === 'antigravity'
                ? syncShellPluginCollection({
                    sourceRoot: SHARED_PLUGIN_DIR,
                    targetDir: target.pluginsDir,
                    sharedNames: sharedPlugins,
                    prevManagedNames: prev.plugins,
                    targetKey: key,
                  })
                : syncLinkedCollection({
                    sourceRoot: SHARED_PLUGIN_DIR,
                    targetDir: target.pluginsDir,
                    sharedNames: sharedPlugins,
                    prevManagedNames: prev.plugins,
                    targetKey: key,
                    kind: 'plugin',
                  });


            const latest=mcpPlan(target,sharedServers,prev);
            if(latest.actual!==comparison.actual||latest.conflict) {
              batch.preserveConfig();
              throw Error('预检后配置发生变化');
            }
            const mcpRes = comparison.status === 'aligned'
              ? {managed:Object.keys(sharedServers).sort(),unchanged:true}
              : target.mcpJsonFile
              ? syncMcpJson(target.mcpJsonFile, sharedServers, prev.mcp, target.envExpandMode)
              : target.mcpTomlFile
                ? syncMcpToml(target.mcpTomlFile, sharedServers, prev.mcp)
                : Array.isArray(target.dshPatchFiles)
                  ? syncMcpDshCordis(target.dshPatchFiles, sharedServers, prev.mcp)
                  : { skipped: true, managed: [] };

            const legacyRes = cleanLegacy ? cleanLegacyDirs(target, sharedSkills) : [];

            next = {
              skills: skillRes.managed || [],
              plugins: pluginRes.managed || [],
              mcp: mcpRes.managed || [],
              mcpDigest: comparison.conflict || (mcpRes.files && !mcpRes.files.length)
                ? prev.mcpDigest : comparison.desired,
              manifestSource: target.skillsManifestFile ? source : undefined,
              manifestFingerprint: target.skillsManifestFile ? manifestInfo.fingerprint : undefined,
              updatedAt: new Date().toISOString(),
            };

            report[key] = {
              skills: skillRes,
              plugins: pluginRes,
              mcp: mcpRes,
              cleanedLegacy: legacyRes,
            };

            if(!mcpRes.files||mcpRes.files.length){
              if(mcpPlan(target,sharedServers,next).status!=='aligned')throw Error('写入校验失败');
            }
            for(const [dir,names,origin] of [[target.skillsDir,target.skillsManifestFile?[]:next.skills,SHARED_SKILL_DIR],
                [target.pluginsDir,key==='antigravity'?[]:next.plugins,SHARED_PLUGIN_DIR]]){
              for(const n of names)if(!tx.exactLink(path.join(dir,n),path.join(origin,n)))throw Error('联接校验失败');
            }
            if(prior&&digest({...next,updatedAt:null})===digest({...prior,updatedAt:null}))next=prior;
          }
          if(next)state[key]=next;else delete state[key];
          if(next!==(prior??null)){writeJsonAtomic(STATE_FILE,state);committed=true;}
          report[key].batch=batch.finish(next);
          if(target.skillsManifestFile) cleanupStaleFilteredSkills(state);
        }catch(err){
          if(prior)state[key]=prior;else delete state[key];
          if(committed)writeJsonAtomic(STATE_FILE,state);
          if(batch)batch.abort();
          report[key]={error:batch?'同步失败，已撤销':'预检未通过',reason:err.review||err.code||'请核对同名实体与配置'};
          if(hookMode)logError(new Error(report[key].error),key);
          else console.error(report[key].error);
        }
      }
    });
  } catch (err) {
    if (hookMode) {
      // 并发子代理同时触发 SessionStart 抢锁超时，说明同行进程正在同步，静默退让不刷错误日志。
      if (err?.code !== 'LOCK_TIMEOUT') logError(err, 'HOOK_MAIN');
    } else {
      throw err;
    }
  }

  if (Object.values(report).some(v=>v.error||v.mcp?.conflict)) {
    if (hookMode) logError(new Error('同步受阻，请运行 --dry-run 查看冲突'),'MCP');
    else process.exitCode = 2;
  }
  if (hookMode) {
    process.stdout.write('{}\n');
  } else {
    console.log(JSON.stringify(report, null, 2));
  }
}

if (require.main === module) {
  main();
}

module.exports = {
  SCRIPT_VERSION,
  TARGETS,
  readStateJsonStrict,
  writeJsonAtomic,
  withFileLock,
  readJsonStrictOrInit,
  readSharedMcpStrict,
  inspectMcpEnvPlaceholders,
  transformMcpValueDeep,
  syncManifestCollection,
  syncShellPluginCollection,
  syncLinkedCollection,
  syncMcpJson,
  syncMcpToml,
  syncMcpDshCordis,
  renderTomlMcpBlock,
  renderDshCordisMcpBlock,
  uninstallTarget,
  runDoctor,
};
