#!/usr/bin/env node
'use strict';
// 自动生成。请修改 scripts 下的源码，再运行 node scripts/build.cjs。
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

const awo_core_events = (() => {
const module = { exports: {} };
'use strict';
const fs=require('node:fs'),path=require('node:path');
function record(dir,kind,agent,name) {
  try {
    const file=path.join(dir,'operations.jsonl');
    if(fs.lstatSync(file,{throwIfNoEntry:false})?.isSymbolicLink())return;
    fs.appendFileSync(file,JSON.stringify({kind,agent,name,at:new Date().toISOString()})+'\n');
  }catch(_){}
}
function schedule(ctx,session) {
  if(!session?.sessionDir)return;
  const dir=path.join(ctx.projectRoot,'_tools'),file=path.join(dir,'awo.cjs');
  if(!fs.lstatSync(file,{throwIfNoEntry:false})?.isFile())return;
  const args=[file,'--background'];
  if(session.isSharedProject)args.push(session.containerName);
  const child=require('node:child_process').spawn(process.execPath,args,{
    cwd:dir,windowsHide:true,detached:true,stdio:'ignore',env:{...process.env,AWO_PROJECT_ROOT:ctx.projectRoot}
  });
  child.on('error',()=>record(dir,'maintenance-failed',ctx.agentKey,''));
  child.unref();
}
module.exports={record,schedule};

return module.exports;
})();


/**
 * 跨 Agent 统一共享项目与会话增量同步引擎（v3.5.5）
 * 架构核心：
 *   - 有项目的会话 -> <HUB_ROOT>\Project\<项目名>\<会话名>\{context, output, temp}（多 AI 共用同一项目，纯标题不加前缀）
 *   - 无项目的散聊 -> <HUB_ROOT>\Project\<客户端名>\<会话名>\{context, output, temp}
 *   - 自动维护共享项目根目录《项目索引.json》与初始化《协作日志.md》表头
 *   - 各客户端独立映射表 _tools\session-map\<agentKey>.json（原子写 + .bak 损坏自动恢复）
 *   - B1 镜像归档：客户端删除会话后移入 _archive\deleted\<agentKey>\，保留 7 天自动物理清理，严格按 agent 归属隔离绝不跨端误删
 *
 * 用法：
 *   1. Stop Hook 模式：node sync-session.cjs --agent <antigravity|codex|claude|cursor>（stdin 接收 JSON，stdout 返回 {}）
 *   2. 启动清理 Hook：node sync-session.cjs --agent <key> --prune-deleted [--hook]
 *   3. 历史批量同步：node sync-session.cjs --agent <key> --all
 *   4. 自检模式：node sync-session.cjs --self-test [--fixtures <dir>]
 *   5. 存储体积报告：node sync-session.cjs --report
 */

const fs = require('fs');
const { readAgentConfig, retentionDays, fileIdentity, samePath, ensureDir, isSymlinkOrJunction, readJsonSafe, sleepSync, writeJsonAtomic, normalizeAgentKeyAlias, withFileLock: lock } = awo_core_common;
const path = require('path');
const os = require('os');
const zlib = require('zlib');

const events=awo_core_events;
const SCRIPT_VERSION = '3.5.5';

// ===================== 配置加载与多端身份解析 =====================

const DEFAULT_AGENT_BUCKETS = {
  antigravity: 'Antigravity',
  codex: 'Codex',
  claude: 'Claude Code',
  deepseekharness: 'DeepSeek Harness',
  cursor: 'Cursor',
  workbuddy: 'Workbuddy AI',
};

const DEFAULT_RESERVED_DIRS = ['_tools', '_archive', '_storage', 'archive'];

function loadAwoConfig() {
  const envRoot = process.env.AWO_PROJECT_ROOT || process.env.AWO_BASE_DIR || '';
  const defaultRoot = envRoot || path.join((path.basename(__dirname) === '_tools' ? path.resolve(__dirname, '../..') : path.join(require('node:os').homedir(), 'AgentHub')), 'Project');
  const cfgCandidates = [
    process.env.AWO_CONFIG_FILE || '',
    path.join(defaultRoot, '_tools', 'awo-config.json'),
    path.join(__dirname, 'awo-config.json'),
  ].filter(Boolean);

  const fileCfg = readAgentConfig(cfgCandidates);

  const projectRoot = envRoot || fileCfg.projectRoot || path.join((path.basename(__dirname) === '_tools' ? path.resolve(__dirname, '../..') : path.join(require('node:os').homedir(), 'AgentHub')), 'Project');
  const agentBuckets = { ...DEFAULT_AGENT_BUCKETS, ...(fileCfg.agentBuckets || {}) };
  const reservedDirs = new Set([
    ...DEFAULT_RESERVED_DIRS,
    ...(Array.isArray(fileCfg.reservedDirs) ? fileCfg.reservedDirs : []),
  ]);
  const deletedRetentionDays = retentionDays(fileCfg);

  return {
    projectRoot,
    agentBuckets,
    reservedDirs,
    deletedRetentionDays,
    backgroundMaintenance: fileCfg.backgroundMaintenance === true,
    enabledAgents: Array.isArray(fileCfg.enabledAgents) ? fileCfg.enabledAgents.map(normalizeAgentKeyAlias) : null,
    invalidConfig:!!fileCfg.invalidConfig,
    agentsMeta: fileCfg.agents || {},
  };
}

function parseCliAgentKey(argv) {
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === '--agent' && argv[i + 1]) {
      return String(argv[i + 1]).trim().toLowerCase();
    }
    if (argv[i].startsWith('--agent=')) {
      return argv[i].slice('--agent='.length).trim().toLowerCase();
    }
  }
  if (process.env.AWO_AGENT_KEY) return process.env.AWO_AGENT_KEY.trim().toLowerCase();
  if (process.env.AWO_AGENT_NAME) {
    const lower = process.env.AWO_AGENT_NAME.trim().toLowerCase();
    if (lower.includes('codex')) return 'codex';
    if (lower.includes('claude')) return 'claude';
    if (lower.includes('deepseek') || lower.includes('dsh') || lower.includes('harness'))
      return 'deepseekharness';
    if (lower.includes('cursor')) return 'cursor';
    if (lower.includes('workbuddy')) return 'workbuddy';
  }
  return 'antigravity';
}


function buildRuntimeContext(explicitAgentKey) {
  const baseCfg = loadAwoConfig();
  const home = process.env.AWO_TEST_HOME || os.homedir();
  const rawKey = normalizeAgentKeyAlias(explicitAgentKey || 'antigravity');
  const agentKey = Object.prototype.hasOwnProperty.call(baseCfg.agentBuckets, rawKey)
    ? rawKey
    : 'antigravity';
  const bucketDirName = baseCfg.agentBuckets[agentKey] || 'Antigravity';
  const agentMeta = baseCfg.agentsMeta[agentKey] || {};
  const agentDisplayName =
    process.env.AWO_AGENT_NAME || agentMeta.displayName || bucketDirName;

  let defaultSessionsRoot = '';
  if (agentKey === 'antigravity') {
    defaultSessionsRoot = path.join(home, '.gemini', 'antigravity', 'brain');
  } else if (agentKey === 'codex') {
    defaultSessionsRoot = path.join(process.env.CODEX_HOME || path.join(home, '.codex'), 'sessions');
  } else if (agentKey === 'claude') {
    defaultSessionsRoot = path.join(home, '.claude', 'projects');
  } else if (agentKey === 'deepseekharness') {
    defaultSessionsRoot = path.join(process.env.DSH_HOME || path.join(home, '.dsh'), 'sessions');
  } else if (agentMeta.sessionsRootRelToHome) {
    defaultSessionsRoot = path.join(home, agentMeta.sessionsRootRelToHome);
  }

  const sourceSessionsRoot = process.env.AWO_SESSIONS_ROOT || defaultSessionsRoot;
  const antigravitySummaryDb =
    process.env.AWO_AGY_SUMMARY_DB ||
    path.join(home, '.gemini', 'antigravity', 'conversation_summaries.db');
  const codexHome = process.env.CODEX_HOME || path.join(home, '.codex');

  const toolsDir = path.join(baseCfg.projectRoot, '_tools');
  const archiveDir = path.join(baseCfg.projectRoot, '_archive');
  const sessionMapDir = path.join(toolsDir, 'session-map');
  const mapFile = path.join(sessionMapDir, `${agentKey}.json`);
  const deletedArchiveDir = path.join(archiveDir, 'deleted', agentKey);
  const dupArchiveDir = path.join(archiveDir, 'dup');
  const lockFile = path.join(toolsDir, 'session-sync.lock');
  const errorLog = path.join(toolsDir, 'sync-error.log');
  const mergeLog = path.join(toolsDir, 'sync-merge.log');

  // 所有客户端桶文件夹名的小写集合（禁止把客户端散聊桶识别成共享项目）
  const bucketNamesLowerMap = new Map();
  for (const [k, bName] of Object.entries(baseCfg.agentBuckets)) {
    bucketNamesLowerMap.set(String(bName).toLowerCase(), { key: k, dirName: bName });
  }
  const reservedLowerSet = new Set(
    Array.from(baseCfg.reservedDirs).map((d) => String(d).toLowerCase())
  );

  return {
    agentKey,
    agentName: agentDisplayName,
    bucketDirName,
    projectRoot: baseCfg.projectRoot,
    backgroundMaintenance: baseCfg.backgroundMaintenance,
    invalidConfig:baseCfg.invalidConfig,
    enabled: rawKey===agentKey && (!baseCfg.enabledAgents || baseCfg.enabledAgents.includes(agentKey)),
    reservedDirs: baseCfg.reservedDirs,
    reservedLowerSet,
    agentBuckets: baseCfg.agentBuckets,
    bucketNamesLowerMap,
    deletedRetentionDays: baseCfg.deletedRetentionDays,
    sourceSessionsRoot,
    antigravitySummaryDb,
    codexHome,
    toolsDir,
    archiveDir,
    dupArchiveDir,
    deletedArchiveDir,
    sessionMapDir,
    mapFile,
    lockFile,
    errorLog,
    mergeLog,
    ignoredSourceEntries: new Set([
      '.system_generated',
      '.user_uploaded',
      'scratch',
      'browser_sandbox',
    ]),
    maxLogBytes: 1024 * 1024,
    maxLogBackups: 3,
    lockMaxWaitMs: Number(process.env.AWO_LOCK_WAIT_MS) || 6000,
    lockRetryIntervalMs: 60,
    lockStaleMs: 10000,
  };
}

// 默认上下文（供模块直接调用时使用）
const ACTIVE_AGENT_KEY = parseCliAgentKey(process.argv.slice(2));
const CONFIG = buildRuntimeContext(ACTIVE_AGENT_KEY);

// ===================== 基础工具、联接检测、日志轮转、原子读写与跨进程锁 =====================


function rotateLogIfNeeded(logPath, maxBytes = CONFIG.maxLogBytes, maxBackups = CONFIG.maxLogBackups) {
  try {
    if (!fs.existsSync(logPath)) return;
    const stat = fs.statSync(logPath);
    if (stat.size < maxBytes) return;
    for (let i = maxBackups; i >= 1; i--) {
      const older = `${logPath}.${i}`;
      const prev = i === 1 ? logPath : `${logPath}.${i - 1}`;
      if (i === maxBackups && fs.existsSync(older)) {
        fs.unlinkSync(older);
      }
      if (fs.existsSync(prev)) {
        fs.renameSync(prev, older);
      }
    }
  } catch (_) {}
}

function logError(err, context = '', ctx = CONFIG) {
  try {
    ensureDir(ctx.toolsDir);
    rotateLogIfNeeded(ctx.errorLog);
    const prefix = context ? `[${ctx.agentKey}:${context}] ` : `[${ctx.agentKey}] `;
    const detail = err && err.stack ? err.stack : String(err);
    fs.appendFileSync(ctx.errorLog, `[${new Date().toISOString()}] ${prefix}${detail}\n`, 'utf8');
  } catch (_) {}
}

function logMergeInfo(message, ctx = CONFIG) {
  try {
    ensureDir(ctx.toolsDir);
    rotateLogIfNeeded(ctx.mergeLog);
    fs.appendFileSync(
      ctx.mergeLog,
      `[${new Date().toISOString()}] [${ctx.agentKey}] ${message}\n`,
      'utf8'
    );
  } catch (_) {}
}



/**
 * 严格读取状态 JSON（session-map\<agent>.json）：损坏时自动尝试 .bak 恢复，仍失败则抛错中止，绝不回退 {}
 */
function readStateJsonStrict(filePath, emptyFallback = {}, ctx = CONFIG) {
  const bakPath = `${filePath}.bak`;
  const tryParseObject = (target) => {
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
        const bakRes = tryParseObject(bakPath);
        if (!bakRes.empty) {
          logError(`主状态文件缺失，已从 .bak 恢复: ${bakPath}`, 'STATE_RECOVER', ctx);
          writeJsonAtomic(filePath, bakRes.value);
          return bakRes.value;
        }
      } catch (_) {}
    }
    return { ...emptyFallback };
  }

  try {
    const res = tryParseObject(filePath);
    if (!res.empty) return res.value;
    if (fs.existsSync(bakPath)) {
      const bakRes = tryParseObject(bakPath);
      if (!bakRes.empty) {
        logError(`主状态文件为空白，已从 .bak 恢复: ${filePath}`, 'STATE_RECOVER', ctx);
        writeJsonAtomic(filePath, bakRes.value);
        return bakRes.value;
      }
    }
    return { ...emptyFallback };
  } catch (primaryErr) {
    logError(`检测到状态文件损坏 (${filePath}): ${primaryErr.message}`, 'STATE_CORRUPT', ctx);
    if (fs.existsSync(bakPath)) {
      try {
        const bakRes = tryParseObject(bakPath);
        if (!bakRes.empty) {
          const corruptCopy = `${filePath}.corrupt.${Date.now()}`;
          try {
            fs.copyFileSync(filePath, corruptCopy);
          } catch (_) {}
          writeJsonAtomic(filePath, bakRes.value, { skipBackup: true });
          logError(
            `已成功从 ${bakPath} 恢复状态文件，损坏副本保存于 ${corruptCopy}`,
            'STATE_RECOVER',
            ctx
          );
          return bakRes.value;
        }
      } catch (bakErr) {
        throw new Error(
          `State file "${filePath}" is corrupted (${primaryErr.message}) and backup "${bakPath}" also failed (${bakErr.message}); aborting write.`
        );
      }
    }
    throw new Error(
      `State file "${filePath}" is corrupted (${primaryErr.message}) and no valid backup "${bakPath}" exists; aborting write.`
    );
  }
}

/**
 * 全局跨进程文件锁（总等待预算 <= 1.8s，锁超过 10s 且确认进程退出才回收）
 */
function withFileLock(lockPath, fn, ctx = CONFIG) {
  return lock(lockPath, fn, ctx);
}

// ===================== 增量文件复制与安全归档 =====================

const SCRATCH_SKIP_DIRS = new Set(['.git', 'node_modules', '.venv', 'venv', '__pycache__', '.cache']);
const SCRATCH_SKIP_EXTS = new Set(['.zip', '.7z', '.rar', '.tar', '.gz', '.bz2', '.xz', '.exe', '.msi', '.iso', '.dmg']);
const SCRATCH_MAX_FILE_BYTES = 20 * 1024 * 1024;
const TRANSIENT_FS_ERRORS = new Set(['EBUSY', 'EPERM', 'ENOENT', 'EACCES']);

function copyFileIfChanged(src, dest, opts = {}) {
  if (!src || !fs.existsSync(src)) return false;
  if (isSymlinkOrJunction(src) || isSymlinkOrJunction(dest) || isSymlinkOrJunction(path.dirname(dest)))
    throw Error('附件路径含联接');
  let srcStat;
  try {
    srcStat = fs.statSync(src);
  } catch (err) {
    if (opts.bestEffort && TRANSIENT_FS_ERRORS.has(err?.code)) return false;
    throw err;
  }
  if (!srcStat.isFile()) return false;
  if (opts.maxFileBytes && srcStat.size > opts.maxFileBytes) return false;
  if (fs.existsSync(dest)) {
    try {
      const destStat = fs.statSync(dest);
      if (destStat.size === srcStat.size && Math.abs(destStat.mtimeMs - srcStat.mtimeMs) < 1000) {
        return false;
      }
    } catch (_) {}
  }
  ensureDir(path.dirname(dest));
  try {
    fs.copyFileSync(src, dest);
  } catch (err) {
    if (opts.bestEffort && TRANSIENT_FS_ERRORS.has(err?.code)) return false;
    throw err;
  }
  try {
    fs.utimesSync(dest, srcStat.atime, srcStat.mtime);
  } catch (_) {}
  return true;
}

// 仅重复目录合并时计算摘要，正常 Hook 不额外读取大文件。
function fileDigest(file) {
  const hash = require('node:crypto').createHash('sha256');
  const fd = fs.openSync(file, 'r');
  try {
    const buf = Buffer.allocUnsafe(65536);
    let n;
    while ((n = fs.readSync(fd, buf, 0, buf.length, null))) hash.update(buf.subarray(0, n));
    return hash.digest('hex');
  } finally { fs.closeSync(fd); }
}

function mergeMissing(src, dest, conflicts) {
  const target = fs.lstatSync(dest, {throwIfNoEntry:false});
  if (target) {
    if (!target.isFile() || fileDigest(src) !== fileDigest(dest)) conflicts.push(dest);
    return false;
  }
  ensureDir(path.dirname(dest));
  fs.copyFileSync(src, dest, fs.constants.COPYFILE_EXCL);
  return true;
}

function syncDirIncremental(srcDir, destDir, copyFn = copyFileIfChanged, opts = {}) {
  if (!srcDir || !fs.existsSync(srcDir)) return 0;
  if (isSymlinkOrJunction(srcDir) || isSymlinkOrJunction(destDir) || isSymlinkOrJunction(path.dirname(destDir)))
    throw Error('同步目录为联接');
  let entries;
  try {
    entries = fs.readdirSync(srcDir, { withFileTypes: true });
  } catch (err) {
    if (opts.bestEffort && TRANSIENT_FS_ERRORS.has(err?.code)) return 0;
    throw err;
  }
  let copied = 0;
  for (const entry of entries) {
    const srcPath = path.join(srcDir, entry.name);
    if (isSymlinkOrJunction(srcPath)) continue;
    if (entry.isDirectory() && opts.skipDirs && opts.skipDirs.has(entry.name.toLowerCase())) continue;
    if (entry.isFile() && opts.skipExts && opts.skipExts.has(path.extname(entry.name).toLowerCase())) continue;
    const destPath = path.join(destDir, entry.name);
    if (fs.lstatSync(destPath, {throwIfNoEntry:false})?.isSymbolicLink()) throw Error('目标为联接，停止同步');
    if (entry.isDirectory()) {
      copied += syncDirIncremental(srcPath, destPath, copyFn, opts);
    } else if (entry.isFile() && copyFn(srcPath, destPath, opts)) {
      copied++;
    }
  }
  return copied;
}

function moveDirToArchive(targetDir, destParentDir, prefixTag = 'dup') {
  if (!targetDir || !fs.existsSync(targetDir)) return null;
  ensureDir(destParentDir);
  const stamp = new Date().toISOString().replace(/[:.]/g, '-');
  const baseName = path.basename(targetDir);
  let archiveDest = path.join(destParentDir, `${stamp}_${prefixTag}_${baseName}`);
  let seq = 1;
  while (fs.existsSync(archiveDest)) {
    archiveDest = path.join(destParentDir, `${stamp}_${prefixTag}_${seq++}_${baseName}`);
  }
  try {
    fs.renameSync(targetDir, archiveDest);
  } catch (err) {
    if (prefixTag === "dup") throw err;
    fs.cpSync(targetDir, archiveDest, { recursive: true });
    fs.rmSync(targetDir, { recursive: true, force: true });
  }
  return archiveDest;
}

// ===================== 标题读取、子代理识别与纯标题命名清洗 =====================

function withReadOnlySqliteCopy(dbPath, queryFn, propagate = false) {
  if (!dbPath || !fs.existsSync(dbPath)) return null;
  let DatabaseSync;
  try {
    ({ DatabaseSync } = require('node:sqlite'));
  } catch (_) {
    return null;
  }
  let entered=false;
  const tmpBase = path.join(
    os.tmpdir(),
    `awo-ro-${process.pid}-${Date.now()}-${Math.random().toString(36).slice(2, 7)}.sqlite`
  );
  try {
    fs.copyFileSync(dbPath, tmpBase);
    for (const ext of ['-wal', '-shm']) {
      if (fs.existsSync(dbPath + ext)) {
        fs.copyFileSync(dbPath + ext, tmpBase + ext);
      }
    }
    const db = new DatabaseSync(tmpBase, { readOnly: true });
    try {
      entered=true;
      return queryFn(db);
    } finally {
      db.close();
    }
  } catch (err) {
    if (entered && propagate) throw err;
    return null;
  } finally {
    for (const ext of ['', '-wal', '-shm']) {
      try {
        if (fs.existsSync(tmpBase + ext)) fs.unlinkSync(tmpBase + ext);
      } catch (_) {}
    }
  }
}

function decodeWorkspaceUrisJson(rawJson) {
  if (!rawJson || typeof rawJson !== 'string') return [];
  try {
    const arr = JSON.parse(rawJson);
    if (!Array.isArray(arr)) return [];
    return arr
      .map((u) => {
        if (typeof u !== 'string') return '';
        if (u.startsWith('file:///')) {
          let p = decodeURIComponent(u.slice('file:///'.length));
          if (/^[a-zA-Z]:/.test(p)) p = p.replace(/\//g, '\\');
          return p;
        }
        return u;
      })
      .filter(Boolean);
  } catch (_) {
    return [];
  }
}

function loadAntigravitySummariesMap(ctx = CONFIG) {
  const map = new Map();
  withReadOnlySqliteCopy(ctx.antigravitySummaryDb, (db) => {
    const rows = db
      .prepare(
        'SELECT conversation_id, title, parent_conversation_id, nesting_depth, workspace_uris, agent_name FROM conversation_summaries'
      )
      .all();
    for (const r of rows) {
      if (!r || !r.conversation_id) continue;
      map.set(r.conversation_id, {
        title: typeof r.title === 'string' ? r.title.trim() : '',
        parentConversationId: r.parent_conversation_id || '',
        nestingDepth: Number(r.nesting_depth || 0),
        agentName: r.agent_name || '',
        workspacePaths: decodeWorkspaceUrisJson(r.workspace_uris),
      });
    }
  });
  return map;
}

function querySingleAntigravitySummary(conversationId, ctx = CONFIG) {
  if (!conversationId) return null;
  return withReadOnlySqliteCopy(ctx.antigravitySummaryDb, (db) => {
    const r = db
      .prepare(
        'SELECT conversation_id, title, parent_conversation_id, nesting_depth, workspace_uris, agent_name FROM conversation_summaries WHERE conversation_id = ? LIMIT 1'
      )
      .get(conversationId);
    if (!r) return null;
    return {
      title: typeof r.title === 'string' ? r.title.trim() : '',
      parentConversationId: r.parent_conversation_id || '',
      nestingDepth: Number(r.nesting_depth || 0),
      agentName: r.agent_name || '',
      workspacePaths: decodeWorkspaceUrisJson(r.workspace_uris),
    };
  });
}

function collectSubagentIdsFromBrain(brainRoot) {
  const subIds = new Set();
  if (!brainRoot || !fs.existsSync(brainRoot)) return subIds;
  for (const entry of fs.readdirSync(brainRoot, { withFileTypes: true })) {
    if (!entry.isDirectory()) continue;
    const subDir = path.join(brainRoot, entry.name, '.system_generated', 'subagents');
    if (!fs.existsSync(subDir)) continue;
    try {
      for (const f of fs.readdirSync(subDir)) {
        if (!f.endsWith('.json')) continue;
        subIds.add(path.basename(f, '.json'));
        const meta = readJsonSafe(path.join(subDir, f), null);
        if (meta && meta.conversationId) subIds.add(meta.conversationId);
      }
    } catch (_) {}
  }
  return subIds;
}

function lookupCodexIndexTitle(sessionId, ctx = CONFIG) {
  if (!sessionId) return '';
  const idxPath = path.join(ctx.codexHome, 'session_index.jsonl');
  if (!fs.existsSync(idxPath)) return '';
  let found = '';
  try {
    for (const line of fs.readFileSync(idxPath, 'utf8').split(/\r?\n/)) {
      if (!line.trim() || !line.includes(sessionId)) continue;
      const obj = JSON.parse(line);
      if (obj && obj.id === sessionId && typeof obj.thread_name === 'string' && obj.thread_name.trim()) {
        found = obj.thread_name.trim();
      }
    }
  } catch (_) {}
  return found;
}

function loadCodexSessionMetaMap(ctx = CONFIG) {
  const map = new Map();
  const idxPath = path.join(ctx.codexHome, 'session_index.jsonl');
  if (fs.existsSync(idxPath)) {
    try {
      for (const line of fs.readFileSync(idxPath, 'utf8').split(/\r?\n/)) {
        if (!line.trim()) continue;
        const obj = JSON.parse(line);
        if (obj && obj.id) {
          const prev = map.get(obj.id) || { title: '', cwd: '', rolloutPath: '' };
          const nextName = typeof obj.thread_name === 'string' ? obj.thread_name.trim() : '';
          map.set(obj.id, {
            title: nextName || prev.title,
            cwd: prev.cwd,
            rolloutPath: prev.rolloutPath,
          });
        }
      }
    } catch (_) {}
  }
  const sqlitePath = path.join(ctx.codexHome, 'state_5.sqlite');
  withReadOnlySqliteCopy(sqlitePath, (db) => {
    const rows = db
      .prepare('SELECT id, rollout_path, cwd, title, first_user_message FROM threads')
      .all();
    for (const r of rows) {
      if (!r || !r.id) continue;
      const prev = map.get(r.id) || { title: '', cwd: '', rolloutPath: '' };
      const cleanCwd = typeof r.cwd === 'string' ? r.cwd.replace(/^\\\\\?\\/, '') : '';
      // session_index.jsonl 保存用户/AI 改名后的中文短标题，优先于 state_5.sqlite 原始首句。
      map.set(r.id, {
        title: prev.title || (typeof r.title === 'string' && r.title.trim()) || '',
        cwd: cleanCwd || prev.cwd,
        rolloutPath: r.rollout_path || prev.rolloutPath,
        firstUserMessage: r.first_user_message || '',
      });
    }
  });
  return map;
}

// 快照仅在单次同步期间有效。失败时绝不重放已进入的写入过程。
function withCodexSnapshot(ctx,fn) {
  if (ctx.agentKey!=='codex') return fn(ctx);
  const file=path.join(ctx.codexHome,'state_5.sqlite');
  const result=withReadOnlySqliteCopy(file,db=>({value:fn({...ctx,codexSnapshot:{file,db}})}),true);
  return result ? result.value : fn(ctx);
}
function codexRead(ctx,fn) {
  if (!ctx.codexSnapshot) return withReadOnlySqliteCopy(path.join(ctx.codexHome,'state_5.sqlite'),fn);
  try {return fn(ctx.codexSnapshot.db);} catch (_) {return null;}
}

function querySingleCodexSummary(sessionId, ctx = CONFIG) {
  if (!sessionId) return null;
  const indexTitle = lookupCodexIndexTitle(sessionId, ctx);
  const row = codexRead(ctx, (db) =>
    db
      .prepare('SELECT id, rollout_path, cwd, title, first_user_message FROM threads WHERE id = ? LIMIT 1')
      .get(sessionId)
  );
  if (row) {
    return {
      title: indexTitle || (typeof row.title === 'string' ? row.title.trim() : ''),
      cwd: typeof row.cwd === 'string' ? row.cwd.replace(/^\\\\\?\\/, '') : '',
      rolloutPath: row.rollout_path || '',
      firstUserMessage: row.first_user_message || '',
    };
  }
  if (indexTitle) {
    return { title: indexTitle, cwd: '', rolloutPath: '', firstUserMessage: '' };
  }
  return null;
}

const WINDOWS_RESERVED_NAMES = /^(CON|PRN|AUX|NUL|COM[1-9]|LPT[1-9])$/i;
// 禁止会话与项目级协作文件/内部保留目录同名
const SESSION_RESERVED_NAMES = /^(context|output|temp|_tools|_archive|项目说明\.md|协作日志\.md|项目索引\.json)$/i;

function cleanPromptForSessionName(raw) {
  if (!raw || typeof raw !== 'string') return '';
  let s = raw;

  const reqMatch = s.match(/<USER_REQUEST>\s*([\s\S]*?)\s*<\/USER_REQUEST>/i);
  if (reqMatch) s = reqMatch[1];

  const myReqMatch = s.match(/#?\s*Files mentioned by the user[\s\S]*?##\s*My request:\s*([\s\S]*)$/i);
  if (myReqMatch) {
    s = myReqMatch[1];
  } else if (/^\s*#?\s*Files mentioned by the user\b/i.test(s)) {
    s = s.replace(/^\s*#?\s*Files mentioned by the user[\s\S]*$/i, ' ');
  }

  s = s.replace(/<(?:ADDITIONAL_METADATA|SYSTEM_MESSAGE|environment_context)[\s\S]*$/i, ' ');
  s = s.replace(/<[^>]{1,120}>/g, ' ');
  s = s.replace(/@\[[^\]]+\]/g, ' ');
  s = s.replace(/\[([^\]]+)\]\([^)]+\)/g, '$1');
  s = s.replace(/https?:\/\/\S+/gi, ' ');
  s = s.replace(/file:\/\/\/\S+/gi, ' ');
  s = s.replace(/[A-Za-z]:[\\/](?:[^\r\n<>:"|?*，。！？；：、（）【】《》“”‘’]+)?/g, ' ');
  s = s.replace(/(?:~|\/Users|\/home)\/[^\s，。！？；：、）\]"']+/g, ' ');

  s = s.replace(/\r?\n/g, ' ').replace(/\s+/g, ' ').trim();
  s = s.replace(/^(?:【[^】]{2,30}】|\[[^\]]{2,30}\])\s*/g, '');
  s = s.replace(/^本会话是从[^，。；]*?(?:迁入|复制)[^，。；]*?[，。；:：\s]*/u, '');
  s = s.replace(/^[`'"“”‘’、，。：；？！\-_~@#]+/, '').trim();
  return s;
}

function sanitizeFolderName(raw, fallback) {
  const cleaned = cleanPromptForSessionName(raw);
  if (!cleaned) return fallback;
  let s = cleaned
    .replace(/[<>:"/\\|?*\x00-\x1f]/g, ' ')
    .replace(/\s+/g, ' ')
    .replace(/[. ]+$/g, '')
    .trim();
  if (s.length > 32) {
    s = s.slice(0, 32).replace(/[. ]+$/g, '').trim();
  }
  if (
    !s ||
    WINDOWS_RESERVED_NAMES.test(s) ||
    SESSION_RESERVED_NAMES.test(s) ||
    /^[-_.,]+$/.test(s)
  ) {
    return fallback;
  }
  return s;
}

// ===================== Hook Payload 归一化与 Transcript 解析 =====================

function normalizeHookPayload(rawPayload, ctx = CONFIG) {
  const conversationId =
    rawPayload.conversationId || rawPayload.session_id || rawPayload.sessionId || '';
  const workspacePaths = Array.isArray(rawPayload.workspacePaths)
    ? rawPayload.workspacePaths.map((p) => String(p).replace(/^\\\\\?\\/, ''))
    : rawPayload.cwd
      ? [String(rawPayload.cwd).replace(/^\\\\\?\\/, '')]
      : [];

  let sourceDir = rawPayload.artifactDirectoryPath || '';
  if (!sourceDir && conversationId && ctx.agentKey === 'antigravity' && ctx.sourceSessionsRoot) {
    const candidateDir = path.join(ctx.sourceSessionsRoot, conversationId);
    if (fs.existsSync(candidateDir) && fs.statSync(candidateDir).isDirectory()) {
      sourceDir = candidateDir;
    }
  }

  const transcriptPath =
    rawPayload.transcriptPath ||
    rawPayload.transcript_path ||
    (sourceDir ? path.join(sourceDir, '.system_generated', 'logs', 'transcript.jsonl') : '');
  const transcriptFullPath = sourceDir
    ? path.join(sourceDir, '.system_generated', 'logs', 'transcript_full.jsonl')
    : '';

  return {
    conversationId,
    workspacePaths,
    sourceDir,
    transcriptPath,
    transcriptFullPath,
    title: rawPayload.title || rawPayload.sessionTitle || rawPayload.thread_name || '',
    lastUserInput: rawPayload.lastUserInput || rawPayload.last_user_input || '',
    lastAssistantMessage: rawPayload.last_assistant_message || '',
    isSubagentHint: Boolean(
      rawPayload.parentConversationId ||
        rawPayload.parent_conversation_id ||
        Number(rawPayload.nestingDepth || rawPayload.nesting_depth || 0) > 0
    ),
  };
}

function isSystemInjectedBlock(text) {
  if (!text) return true;
  const trimmed = text.trim();
  return (
    trimmed.startsWith('<environment_context>') ||
    trimmed.startsWith('<permissions instructions>') ||
    trimmed.startsWith('<app-context>') ||
    trimmed.startsWith('# AGENTS.md instructions') ||
    trimmed.startsWith('The following is a <SYSTEM_MESSAGE>')
  );
}

function extractUserRequestText(raw) {
  if (!raw || typeof raw !== 'string') return '';
  const m = raw.match(/<USER_REQUEST>\s*([\s\S]*?)\s*<\/USER_REQUEST>/i);
  if (m) return m[1].trim();
  return raw
    .replace(/<ADDITIONAL_METADATA>[\s\S]*?<\/ADDITIONAL_METADATA>/gi, '')
    .replace(/<USER_SETTINGS_CHANGE>[\s\S]*?<\/USER_SETTINGS_CHANGE>/gi, '')
    .replace(/The following is a <SYSTEM_MESSAGE>[\s\S]*$/i, '')
    .trim();
}

function extractPlainText(content) {
  if (!content) return '';
  if (typeof content === 'string') return content.trim();
  if (Array.isArray(content)) {
    return content
      .map((part) => (typeof part === 'string' ? part : part && part.text ? part.text : ''))
      .filter(Boolean)
      .join('\n')
      .trim();
  }
  return '';
}

function readTranscriptLines(transcriptPath, bytes) {
  if (!transcriptPath || !fs.existsSync(transcriptPath)) return [];
  if (transcriptPath.endsWith('.zstd') && typeof zlib.zstdDecompressSync === 'function') {
    const buf = bytes || fs.readFileSync(transcriptPath);
    const magic = Buffer.from([0x28, 0xb5, 0x2f, 0xfd]);
    const offsets = [];
    let idx = 0;
    while (idx < buf.length) {
      const pos = buf.indexOf(magic, idx);
      if (pos === -1) break;
      offsets.push(pos);
      idx = pos + 4;
    }
    if (offsets.length <= 1) {
      try {
        return zlib.zstdDecompressSync(buf).toString('utf8').split(/\r?\n/);
      } catch (_) {
        return [];
      }
    }
    let out = '';
    for (let i = 0; i < offsets.length; i++) {
      const slice = buf.subarray(offsets[i], i + 1 < offsets.length ? offsets[i + 1] : buf.length);
      try {
        out += zlib.zstdDecompressSync(slice).toString('utf8') + '\n';
      } catch (_) {}
    }
    return out.split(/\r?\n/);
  }
  return (bytes ? bytes.toString('utf8') : fs.readFileSync(transcriptPath, 'utf8')).split(/\r?\n/);
}

function parseTranscript(transcriptPath,bytes) {
  const result = {
    sessionId: '',
    cwd: '',
    title: '',
    firstUserPrompt: '',
    createdAt: '',
    hasExplicitUserInput: false,
    looksLikeAgyFormat: false,
    isLikelySubagent: false,
    turns: [],
  };
  if (!transcriptPath || !fs.existsSync(transcriptPath)) return result;

  const primaryTurns = [];
  const fallbackTurns = [];
  let sawAgyStep = false;
  let sawAgyExplicitUser = false;

  const lines = readTranscriptLines(transcriptPath,bytes);
  for (const line of lines) {
    if (!line.trim()) continue;
    let obj;
    try {
      obj = JSON.parse(line);
      if (!obj || typeof obj!=='object' || Array.isArray(obj)) throw Error('日志结构异常');
    } catch (_) {
      result.incomplete=true;
      continue;
    }
    // 只核实明确的会话字段，工具调用和消息的普通 id 不能当会话 ID。
    const sid=obj.conversationId || obj.session_id || obj.sessionId ||
      (obj.type==='session' && obj.id) ||
      (obj.type==='session_meta' && (obj.payload?.session_id || obj.payload?.id));
    if (typeof sid==='string' && sid) {
      if(result.explicitId && result.explicitId!==sid) result.mixedIds=true;
      result.explicitId ||= sid;
    }
    const rawTs =
      obj.created_at ||
      obj.timestamp ||
      (typeof obj.createdAt === 'number' ? new Date(obj.createdAt).toISOString() : obj.createdAt) ||
      (typeof obj.time === 'number' ? new Date(obj.time).toISOString() : '') ||
      (obj.payload && obj.payload.timestamp) ||
      '';
    const ts = rawTs ? String(rawTs) : '';
    if (!result.createdAt && ts) result.createdAt = ts;

    if (!result.sessionId) {
      const sid =
        obj.conversationId ||
        obj.session_id ||
        obj.sessionId ||
        (obj.type === 'session' && obj.id) ||
        (obj.payload && (obj.payload.session_id || obj.payload.id));
      if (sid && typeof sid === 'string') result.sessionId = sid;
    }
    if (!result.cwd) {
      const rawCwd =
        obj.cwd ||
        (obj.payload && obj.payload.cwd) ||
        (obj.payload &&
          Array.isArray(obj.payload.runtime_workspace_roots) &&
          obj.payload.runtime_workspace_roots[0]);
      if (rawCwd && typeof rawCwd === 'string') {
        result.cwd = rawCwd.replace(/^\\\\\?\\/, '');
      }
    }
    if (!result.title && typeof obj.summary === 'string' && obj.summary.trim()) {
      result.title = obj.summary.trim();
    }
    // DeepSeek Harness v4 session/title & delegationDepth
    if (obj.type === 'session/title' && obj.data && typeof obj.data.title === 'string' && obj.data.title.trim()) {
      result.title = obj.data.title.trim();
    }
    if (
      obj.isSidechain === true ||
      (obj.payload && obj.payload.is_subagent === true) ||
      (obj.type === 'session' && Number(obj.delegationDepth || 0) > 0)
    ) {
      result.isLikelySubagent = true;
    }

    // DeepSeek Harness v4 user/message & assistant/message
    if (obj.type === 'user/message' && obj.data) {
      const text = extractPlainText(obj.data.content);
      if (text) primaryTurns.push({ role: 'user', time: ts, text });
      continue;
    }
    if (obj.type === 'assistant/message' && obj.data && obj.data.message) {
      const text = extractPlainText(obj.data.message.content);
      if (text) primaryTurns.push({ role: 'assistant', time: ts, model: '', text });
      continue;
    }

    if (typeof obj.step_index === 'number' && typeof obj.source === 'string') {
      sawAgyStep = true;
    }

    // 1. Antigravity
    if (obj.type === 'USER_INPUT' && obj.source === 'USER_EXPLICIT') {
      sawAgyExplicitUser = true;
      const text = extractUserRequestText(obj.content);
      if (text) primaryTurns.push({ role: 'user', time: ts, text });
      continue;
    }
    if (obj.type === 'PLANNER_RESPONSE' && typeof obj.content === 'string' && obj.content.trim()) {
      primaryTurns.push({
        role: 'assistant',
        time: ts,
        model: obj.model || '',
        text: obj.content.trim(),
      });
      continue;
    }

    // 2. Codex event_msg
    if (obj.type === 'event_msg' && obj.payload && typeof obj.payload === 'object') {
      const p = obj.payload;
      if (p.type === 'user_message' && typeof p.message === 'string' && p.message.trim()) {
        primaryTurns.push({ role: 'user', time: ts, text: p.message.trim() });
        continue;
      }
      if (p.type === 'agent_message' && typeof p.message === 'string' && p.message.trim()) {
        primaryTurns.push({
          role: 'assistant',
          time: ts,
          model: obj.model || '',
          text: p.message.trim(),
        });
        continue;
      }
      if (p.type === 'item_completed' && p.item && typeof p.item === 'object') {
        const itemType = String(p.item.type || '');
        const text = extractPlainText(p.item.content || p.item.text);
        if (!text) continue;
        if (itemType === 'UserMessage' || itemType === 'user_message') {
          primaryTurns.push({ role: 'user', time: ts, text });
        } else if (itemType === 'AgentMessage' || itemType === 'agent_message') {
          primaryTurns.push({ role: 'assistant', time: ts, model: obj.model || '', text });
        }
        continue;
      }
    }

    // 3. Claude Code / 通用回退
    if (sawAgyStep) continue;
    const payload = obj.type === 'response_item' && obj.payload ? obj.payload : obj;
    const role = payload.role || (payload.message && payload.message.role);
    const rawContent = payload.content || (payload.message && payload.message.content);
    const plainText = extractPlainText(rawContent);
    if (!plainText || isSystemInjectedBlock(plainText)) continue;

    if (role === 'user') {
      fallbackTurns.push({ role: 'user', time: ts, text: plainText });
    } else if (role === 'assistant') {
      fallbackTurns.push({ role: 'assistant', time: ts, model: obj.model || '', text: plainText });
    }
  }

  result.looksLikeAgyFormat = sawAgyStep;
  const chosen = primaryTurns.length > 0 ? primaryTurns : fallbackTurns;
  for (const t of chosen) {
    const prev = result.turns[result.turns.length - 1];
    if (prev && prev.role === t.role && prev.text === t.text) continue;
    result.turns.push(t);
    if (t.role === 'user') {
      result.hasExplicitUserInput = true;
      if (!result.firstUserPrompt) result.firstUserPrompt = t.text;
    }
  }

  if (sawAgyStep && !sawAgyExplicitUser) {
    result.isLikelySubagent = true;
  }

  return result;
}

// ===================== v3.0 共享项目 / 客户端散聊分流路由与项目索引维护 =====================

function normalizePath(p) {
  if (!p || typeof p !== 'string') return '';
  return path.resolve(p.replace(/^\\\\\?\\/, '')).replace(/[\\/]+$/, '');
}

function listUserOutputRelativeFiles(sessionDir, subdirs = null) {
  const outDir = path.join(sessionDir, 'output');
  const relFiles = [];
  if (!fs.lstatSync(outDir,{throwIfNoEntry:false})?.isDirectory()) return relFiles;
  const stack = [outDir];
  while (stack.length > 0) {
    const cur = stack.pop();
    for (const entry of fs.readdirSync(cur, { withFileTypes: true })) {
      if (isSymlinkOrJunction(path.join(cur, entry.name))) continue;
      if (cur === outDir && entry.name === 'artifacts') continue;
      const full = path.join(cur, entry.name);
      if (entry.isDirectory()) {
        subdirs?.push(path.relative(outDir, full).split(path.sep).join('/'));
        stack.push(full);
      } else if (entry.isFile()) {
        relFiles.push(path.relative(outDir, full).replace(/\\/g, '/'));
      }
    }
  }
  return relFiles.sort();
}

function countUserOutputFiles(sessionDir) {
  return listUserOutputRelativeFiles(sessionDir).length;
}

/**
 * 判断某一级目录名是否为共享项目（既不在 reservedDirs，也不是任何客户端散聊桶名）
 */
function isSharedProjectDirName(dirName, ctx = CONFIG) {
  if (!dirName || dirName.startsWith('.')) return false;
  const lower = dirName.toLowerCase();
  if (ctx.reservedLowerSet.has(lower)) return false;
  if (ctx.bucketNamesLowerMap.has(lower)) return false;
  return true;
}

/**
 * v3.0 核心路由分流算法：
 * 1. 工作区位于 <HUB_ROOT>\Project\<X>(\...)：
 *    - 若 <X> 是共享项目名 -> 归入共享项目 <HUB_ROOT>\Project\<X>（isSharedProject = true）
 *    - 若 <X> 是某客户端散聊桶名（如 Antigravity\DemoProject 过渡联接或直接打开桶）：
 *      - 若存在二级路径 <X>\<Y>，且顶层 <HUB_ROOT>\Project\<Y> 是真实存在的共享项目目录（过渡期兼容旧窗口打开的 Junction 路径！） -> 自动路由到顶层共享项目 <Y>！
 *      - 否则归入当前客户端散聊桶 <HUB_ROOT>\Project\<ctx.bucketDirName>（isSharedProject = false）
 * 2. 其他情况（无工作区，或工作区在 <HUB_ROOT>\Project\ 之外） -> 归入当前客户端散聊桶
 */
function resolveProjectOrBucket(workspacePaths, ctx = CONFIG) {
  const rootNorm = normalizePath(ctx.projectRoot);
  const rootLower = rootNorm.toLowerCase();

  for (const ws of workspacePaths || []) {
    const norm = normalizePath(ws);
    if (!norm) continue;
    if (norm.toLowerCase().startsWith(rootLower + path.sep)) {
      const parts = norm.slice(rootNorm.length + 1).split(/[\\/]+/).filter(Boolean);
      if (parts.length === 0) continue;

      const topSeg = parts[0];
      const topLower = topSeg.toLowerCase();
      if (ctx.reservedLowerSet.has(topLower)) continue;

      // 情况 A：一级子目录是客户端散聊桶（如 Antigravity）
      if (ctx.bucketNamesLowerMap.has(topLower)) {
        // 过渡期无缝兼容：如果旧窗口仍打开着 Antigravity\<项目名>（Junction），而顶层 Project\<项目名> 已存在且为共享项目，直接归入顶层共享项目！
        if (parts.length >= 2 && isSharedProjectDirName(parts[1], ctx)) {
          const promotedTopProj = path.join(ctx.projectRoot, parts[1]);
          const legacy = path.join(ctx.projectRoot,topSeg,parts[1]);
          if (fs.lstatSync(promotedTopProj,{throwIfNoEntry:false})?.isDirectory() &&
              !isSymlinkOrJunction(path.dirname(legacy)) && isSymlinkOrJunction(legacy) &&
              samePath(path.resolve(path.dirname(legacy),fs.readlinkSync(legacy)),promotedTopProj)) {
            return {
              parentDir: promotedTopProj,
              containerName: parts[1],
              isSharedProject: true,
              directSessionDir: null,
              directSessionName: null,
            };
          }
        }
        return {
          parentDir: path.join(ctx.projectRoot, ctx.bucketDirName),
          containerName: ctx.bucketDirName,
          isSharedProject: false,
          directSessionDir: null,
          directSessionName: null,
        };
      }

      // 情况 B：一级子目录是顶层共享项目 <HUB_ROOT>\Project\<项目名>
      const projectDir = path.join(ctx.projectRoot, topSeg);
      if (parts.length >= 2) {
        const candidateSession = path.join(projectDir, parts[1]);
        if (
          !isSymlinkOrJunction(projectDir) && !isSymlinkOrJunction(candidateSession) &&
          !isSymlinkOrJunction(path.join(candidateSession,'context')) &&
          fs.existsSync(path.join(candidateSession, 'context', '元数据.json'))
        ) {
          return {
            parentDir: projectDir,
            containerName: topSeg,
            isSharedProject: true,
            directSessionDir: candidateSession,
            directSessionName: parts[1],
          };
        }
      }
      return {
        parentDir: projectDir,
        containerName: topSeg,
        isSharedProject: true,
        directSessionDir: null,
        directSessionName: null,
      };
    }
  }

  // 默认回退：无工作区或外部路径 -> 当前客户端散聊桶
  return {
    parentDir: path.join(ctx.projectRoot, ctx.bucketDirName),
    containerName: ctx.bucketDirName,
    isSharedProject: false,
    directSessionDir: null,
    directSessionName: null,
  };
}

// 所有命中路径都要同时核对桶、客户端和会话 ID，不能仅凭同名目录或旧映射认领。
function validSessionTarget(dir,id,ctx) {
  if (typeof dir !== 'string' || !path.isAbsolute(dir)) return false;
  const parent = path.dirname(dir), container = path.basename(parent);
  if (!samePath(path.dirname(parent),ctx.projectRoot) ||
      !(container === ctx.bucketDirName || isSharedProjectDirName(container,ctx)) ||
      !safeSegment(path.basename(dir)) || container.startsWith('.')) return false;
  for (const d of [parent,dir,path.join(dir,'context')])
    if (!fs.lstatSync(d,{throwIfNoEntry:false})?.isDirectory()) return false;
  return sessionOwner(dir,id,ctx);
}

function projectHistory(ctx) {
  const file = path.join(ctx.toolsDir,'project-registry.json');
  if (!fs.existsSync(file)) return {};
  if (!fs.lstatSync(file).isFile()) throw Error('项目登记文件类型异常');
  return JSON.parse(fs.readFileSync(file,'utf8').replace(/^\uFEFF/,'')).lifecycle || {};
}

function findAllSessionsByMetadata(conversationId, ctx = CONFIG) {
  const matches = [];
  if (!fs.existsSync(ctx.projectRoot)) return matches;
  for (const pEntry of fs.readdirSync(ctx.projectRoot, { withFileTypes: true })) {
    if (!pEntry.isDirectory()) continue;
    const pLower = pEntry.name.toLowerCase();
    if (ctx.reservedLowerSet.has(pLower) ||
        (ctx.bucketNamesLowerMap.has(pLower) && pEntry.name !== ctx.bucketDirName)) continue;
    const pPath = path.join(ctx.projectRoot, pEntry.name);
    if (isSymlinkOrJunction(pPath)) continue;

    let sessionDirs;
    try {
      sessionDirs = fs.readdirSync(pPath, { withFileTypes: true });
    } catch (_) {
      continue;
    }
    for (const sEntry of sessionDirs) {
      if (!sEntry.isDirectory()) continue;
      const sessionDir = path.join(pPath, sEntry.name);
      if (isSymlinkOrJunction(sessionDir)) continue;
      if (validSessionTarget(sessionDir,conversationId,ctx)) {
        matches.push({
          sessionDir,
          containerName: pEntry.name,
          isSharedProject: isSharedProjectDirName(pEntry.name, ctx),
          sessionName: sEntry.name,
          outputFiles: countUserOutputFiles(sessionDir),
        });
      }
    }
  }
  return matches;
}

function reconcileDuplicateSessionDirs(matches, preferredMappedPath, ctx = CONFIG) {
  if (matches.length <= 1) return matches[0] || null;
  const sorted = [...matches].sort((a, b) => {

    const aIsMapped =
      preferredMappedPath && a.sessionDir.toLowerCase() === preferredMappedPath.toLowerCase();
    const bIsMapped =
      preferredMappedPath && b.sessionDir.toLowerCase() === preferredMappedPath.toLowerCase();
    if (aIsMapped !== bIsMapped) return aIsMapped ? -1 : 1;
    if (b.outputFiles !== a.outputFiles) return b.outputFiles - a.outputFiles;
    return 0;
  });
  const primary = sorted[0];
  for (let i = 1; i < sorted.length; i++) {
    const dup = sorted[i];
    if (dup.sessionDir.toLowerCase() === primary.sessionDir.toLowerCase()) continue;
    const conflicts = [];
    const copiedCount = syncDirIncremental(
      dup.sessionDir,
      primary.sessionDir,
      (src, dest) => mergeMissing(src, dest, conflicts)
    );
    const archivedTo = moveDirToArchive(dup.sessionDir, ctx.dupArchiveDir, 'dup');
    logMergeInfo(
      `合并重复会话目录: from="${dup.sessionDir}" -> primary="${primary.sessionDir}", conflicts=${JSON.stringify(conflicts)}, copiedMissingFiles=${copiedCount}, archivedTo="${archivedTo}"`,
      ctx
    );
  }
  return primary;
}

function resolveSessionTarget(
  conversationId,
  workspacePaths,
  preferredNameSource,
  createdAt,
  options = {},
  ctx = CONFIG
) {
  const sessionMap = Object.assign(Object.create(null),readStateJsonStrict(ctx.mapFile, {}, ctx));
  const mappedPath = sessionMap[conversationId];

  if (!options.forceScanDuplicates && validSessionTarget(mappedPath,conversationId,ctx)) {
    const containerName = path.basename(path.dirname(mappedPath));
    return {sessionDir:mappedPath,containerName,isSharedProject:isSharedProjectDirName(containerName,ctx),
      sessionName:path.basename(mappedPath)};
  }

  // 慢速路径：扫描各共享项目与散聊桶中的 元数据.json
  const matches = findAllSessionsByMetadata(conversationId, ctx);
  if (matches.length > 0) {
    const chosen = reconcileDuplicateSessionDirs(matches, mappedPath, ctx);
    if (sessionMap[conversationId] !== chosen.sessionDir) {
      sessionMap[conversationId] = chosen.sessionDir;
      writeJsonAtomic(ctx.mapFile, sessionMap);
    }
    return {
      sessionDir: chosen.sessionDir,
      containerName: chosen.containerName,
      isSharedProject: chosen.isSharedProject,
      sessionName: chosen.sessionName,
    };
  }

  const route = resolveProjectOrBucket(workspacePaths, ctx);
  // 旧映射失效时不把旧窗口的对话写进同路径新工程。真实恢复会先命中上方的原元数据。
  if (mappedPath) {
    if (typeof mappedPath==='string' && fs.lstatSync(mappedPath,{throwIfNoEntry:false})?.isDirectory())
      return {skipped:true,reason:'ownership-unverified'};
    return null;
  }
  // 归档已保留原副本时，延迟到达的旧窗口不能占用恢复路径。
  if (fs.existsSync(ctx.deletedArchiveDir) && sessionBin(ctx).items.some(x=>x.conversationId===conversationId))
    return {skipped:true,reason:'archived-session'};
  if (route.isSharedProject) {
    const previous = projectHistory(ctx)[route.containerName.toLowerCase()];
    // 导入的外部对话可能早于项目创建；只有原始工作区相符或正在批量导入时才按时间拦截。
    const original = options.originalCwd && resolveProjectOrBucket([options.originalCwd],ctx);
    if (previous && previous.action !== 'restored' && Date.parse(createdAt) <= previous.at &&
        (options.forceScanDuplicates || samePath(original?.parentDir,route.parentDir))) return null;
  }
  if (route.directSessionDir && validSessionTarget(route.directSessionDir,conversationId,ctx)) {
    sessionMap[conversationId] = route.directSessionDir;
    writeJsonAtomic(ctx.mapFile,sessionMap);
    return {sessionDir:route.directSessionDir,containerName:route.containerName,
      isSharedProject:true,sessionName:route.directSessionName};
  }

  // 已归档或已从磁盘移除的工作区可能仍收到旧窗口 Hook，禁止据此重建项目。
  if (route.isSharedProject && !fs.lstatSync(route.parentDir,{throwIfNoEntry:false})?.isDirectory())
    return null;
  if (isSymlinkOrJunction(route.parentDir)) return null;
  ensureDir(route.parentDir);

  const shortId = String(conversationId || 'unknown').slice(0,8).replace(/[^a-zA-Z0-9_-]/g,'_');
  const dateTag = String(createdAt || new Date().toISOString())
    .slice(0, 10)
    .replace(/[^0-9]/g, '')
    .padEnd(8, '0')
    .slice(0, 8);
  const fallbackName = `会话_${dateTag}_${shortId}`;
  // 纯标题命名，绝不加客户端前缀
  let sessionName = sanitizeFolderName(preferredNameSource, fallbackName);
  let sessionDir = path.join(route.parentDir, sessionName);

  // 跨端防撞名与源码目录保护：若同名文件夹已存在（可能是另一 AI 建的会话，或是项目内的源码文件夹如 src），自动追加后缀绝不覆盖！
  if (fs.existsSync(sessionDir) || isSymlinkOrJunction(sessionDir)) {
    if (!validSessionTarget(sessionDir,conversationId,ctx)) {
      sessionName = `${sessionName}_${dateTag}_${shortId}`;
      sessionDir = path.join(route.parentDir, sessionName);
      let seq = 2;
      while (fs.existsSync(sessionDir) || isSymlinkOrJunction(sessionDir)) {
        sessionName = `${sanitizeFolderName(preferredNameSource, fallbackName)}_${dateTag}_${shortId}_${seq++}`;
        sessionDir = path.join(route.parentDir, sessionName);
      }
    }
  }

  return {
    commitMapping() {
      sessionMap[conversationId]=sessionDir;
      writeJsonAtomic(ctx.mapFile,sessionMap);
    },
    sessionDir,
    containerName: route.containerName,
    isSharedProject: route.isSharedProject,
    sessionName,
  };
}

function outputsUnchanged(dir, subdirs, since) {
  // 先检查父目录再检查子目录。目录结构发生变化或出现联接时重新扫描。
  const known = new Set();
  for (const rel of ['', ...subdirs]) {
    if (typeof rel !== 'string' || /[\\:]/.test(rel)) return false;
    const parts = rel.split('/');
    if (rel && (parts.some(x=>!x || x==='.' || x==='..') ||
        !known.has(parts.slice(0,-1).join('/')))) return false;
    const st = fs.lstatSync(path.join(dir,'output',rel),{throwIfNoEntry:false});
    if (!st?.isDirectory() || st.mtimeMs >= since) return false;
    known.add(rel);
  }
  return true;
}

function refreshSharedProjectIndex(projectDir, projectName, activeSession = null, scan = null) {
  if (!projectDir || !fs.existsSync(projectDir) || isSymlinkOrJunction(projectDir)) return null;

  // 普通会话只重扫当前成果和有变化的目录。手动刷新、恢复和删除保留全量路径。
  const indexPath = path.join(projectDir, '项目索引.json');
  const indexStat = activeSession ? fs.lstatSync(indexPath,{throwIfNoEntry:false}) : null;
  const old = indexStat?.isFile() ? readJsonSafe(indexPath,null) : null;
  const cached = new Map();
  if (old?.schemaVersion === '3.0.0' && old.projectName === projectName &&
      Array.isArray(old.sessions) && old.sessions.length === old.totalSessions) {
    for (const row of old.sessions) {
      if (row?.conversationId && Array.isArray(row.outputDirs) && Array.isArray(row.outputFiles) &&
          row.outputFiles.every(file => typeof file === 'string' && file.startsWith(row.sessionName + '/output/')))
        cached.set(row.sessionName,row);
    }
  }
  const sessions = [];
  const agentsSet = new Set();
  const indexed=[];

  for (const entry of fs.readdirSync(projectDir, { withFileTypes: true })) {
    if (!entry.isDirectory()) continue;
    const sDir = path.join(projectDir, entry.name);
    if (isSymlinkOrJunction(sDir)) continue;
    const context = path.join(sDir, 'context');
    if (!fs.lstatSync(context,{throwIfNoEntry:false})?.isDirectory()) continue;
    const metaPath = path.join(context,'元数据.json');
    if (!fs.lstatSync(metaPath,{throwIfNoEntry:false})?.isFile()) continue;
    const meta = readJsonSafe(metaPath, null);
    if (!meta) continue;

    if (scan) indexed.push([sDir,meta]);
    const agentLabel = meta.agent || 'Unknown';
    agentsSet.add(agentLabel);
    const previous = cached.get(entry.name);
    const reusable = previous && entry.name !== activeSession &&
      previous.conversationId === (meta.conversationId || meta.id) &&
      previous.updatedAt === meta.updatedAt;
    const reuse = reusable && outputsUnchanged(sDir,previous.outputDirs,indexStat.mtimeMs);
    const outputDirs = reuse ? previous.outputDirs : [];
    const outputFiles = reuse ? previous.outputFiles
      : listUserOutputRelativeFiles(sDir,outputDirs).map(rel => entry.name + '/output/' + rel);

    sessions.push({
      sessionName: entry.name,
      agent: agentLabel,
      agentKey: meta.agentKey || '',
      conversationId: meta.conversationId || meta.id || '',
      title: meta.title || entry.name,
      createdAt: meta.createdAt || '',
      updatedAt: meta.updatedAt || '',
      turnCount: Number(meta.turnCount || 0),
      outputFiles,
      outputDirs,
    });
  }

  sessions.sort((a, b) => String(b.updatedAt).localeCompare(String(a.updatedAt)));

  const indexData = {
    schemaVersion: '3.0.0',
    projectName: projectName || path.basename(projectDir),
    updatedAt: new Date().toISOString(),
    participatingAgents: Array.from(agentsSet).sort(),
    totalSessions: sessions.length,
    sessions,
  };

  if (scan) scan.set(projectDir,indexed);
  writeJsonAtomic(path.join(projectDir, '项目索引.json'), indexData, { skipBackup: true });

  const collabLogPath = path.join(projectDir, '协作日志.md');
  if (!fs.existsSync(collabLogPath)) {
    const header = `# ${projectName || path.basename(projectDir)} 协作日志\n\n> 多 AI 协同交接流水账：每个阶段会话收工时在末尾追加一条记录（时间 · Agent 名 · 会话名 · 完成内容 · 产出路径 · 下一步建议），只追加，不删改旧记录。\n`;
    fs.writeFileSync(collabLogPath, header, 'utf8');
  }

  return indexData;
}

// ===================== 单次会话同步与批量历史同步 =====================

function buildConversationMarkdown(meta, parsed, ctx = CONFIG) {
  const locationLabel = meta.isSharedProject
    ? `${meta.projectName}（多 AI 共享项目）`
    : `${meta.projectName}（无项目散聊桶）`;
  const lines = [
    `# ${meta.title || meta.sessionName}`,
    '',
    `- **Agent**：${meta.agent || ctx.agentName}`,
    `- **归属位置**：${locationLabel}`,
    `- **会话文件夹**：${meta.sessionName}`,
    `- **会话 ID**：\`${meta.conversationId}\``,
  ];
  if (meta.createdAt) lines.push(`- **创建时间**：${meta.createdAt}`);
  lines.push(`- **最后同步**：${meta.updatedAt}`);
  if (meta.workspacePaths && meta.workspacePaths.length > 0) {
    lines.push(`- **工作区**：${meta.workspacePaths.join(', ')}`);
  }
  lines.push('', '---', '');

  let round = 0;
  for (const turn of parsed.turns) {
    if (turn.role === 'user') {
      round++;
      lines.push(`## 第 ${round} 轮 · 用户${turn.time ? ` (${turn.time})` : ''}`, '', turn.text, '');
    } else {
      const modelTag = turn.model ? ` · ${turn.model}` : '';
      lines.push(
        `### 助手回复${modelTag}${turn.time ? ` (${turn.time})` : ''}`,
        '',
        turn.text,
        '',
        '---',
        ''
      );
    }
  }
  return lines.join('\n');
}

function replaceRecord(file,body) {
  const stage=file+'.tmp-'+require('node:crypto').randomUUID();
  try {
    fs.writeFileSync(stage,body,{flag:'wx'});
    fs.renameSync(stage,file);
  } finally {try {fs.unlinkSync(stage);} catch (_) {}}
}

function syncOneSessionUnlocked(rawPayload, options = {}, ctx = CONFIG) {
  const info = normalizeHookPayload(rawPayload, ctx);
  if (!info.conversationId) return null;

  if (info.isSubagentHint && !options.allowSubagent) {
    return { skipped: true, reason: 'subagent', conversationId: info.conversationId };
  }

  let externalSummary = options.summaryInfo || null;
  if (!externalSummary && ctx.agentKey === 'antigravity') {
    externalSummary = querySingleAntigravitySummary(info.conversationId, ctx);
  } else if (!externalSummary && ctx.agentKey === 'codex') {
    const codexRow = querySingleCodexSummary(info.conversationId, ctx);
    if (codexRow) {
      if (!info.transcriptPath && codexRow.rolloutPath) {
        info.transcriptPath = codexRow.rolloutPath;
      }
      externalSummary = {
        title: codexRow.title,
        workspacePaths: codexRow.cwd ? [codexRow.cwd] : [],
      };
    }
  }

  if (
    externalSummary &&
    (externalSummary.parentConversationId || externalSummary.nestingDepth > 0) &&
    !options.allowSubagent
  ) {
    return { skipped: true, reason: 'subagent-db', conversationId: info.conversationId };
  }

  if (info.sourceDir && (isSymlinkOrJunction(info.sourceDir) ||
      isSymlinkOrJunction(path.join(info.sourceDir,'.system_generated')) ||
      isSymlinkOrJunction(path.join(info.sourceDir,'.system_generated','logs')))) throw Error('原始会话路径含联接');
  const source=info.transcriptPath;
  const bytes=source && fs.lstatSync(source,{throwIfNoEntry:false})?.isFile() ? fs.readFileSync(source) : null;
  const parsed=parseTranscript(source,bytes);
  const originalTurns=parsed.turns.length;
  if (
    info.lastAssistantMessage &&
    typeof info.lastAssistantMessage === 'string' &&
    info.lastAssistantMessage.trim()
  ) {
    const lastText = info.lastAssistantMessage.trim();
    const lastTurn = parsed.turns[parsed.turns.length - 1];
    if (!lastTurn || lastTurn.role !== 'assistant' || lastTurn.text !== lastText) {
      parsed.turns.push({
        role: 'assistant',
        time: new Date().toISOString(),
        model: rawPayload.model || '',
        text: lastText,
      });
    }
  }

  if (parsed.isLikelySubagent && !options.allowSubagent && !info.lastUserInput) {
    return { skipped: true, reason: 'subagent-transcript', conversationId: info.conversationId };
  }

  let workspacePaths = info.workspacePaths;
  if (workspacePaths.length === 0 && externalSummary && externalSummary.workspacePaths?.length) {
    workspacePaths = externalSummary.workspacePaths;
  }
  if (workspacePaths.length === 0 && parsed.cwd) {
    workspacePaths = [parsed.cwd];
  }

  const resolvedTitle =
    info.title || (externalSummary && externalSummary.title) || parsed.title || '';
  const preferredNameSource = resolvedTitle || parsed.firstUserPrompt || info.lastUserInput;

  const skip=reason=>{
    if (!options.skipAutoPrune) runLinkedProjectSync(ctx, { silentLockTimeout: Boolean(options.silentLockTimeout) });
    return {skipped:true,reason,conversationId:info.conversationId};
  };
  if (parsed.mixedIds || (parsed.explicitId && parsed.explicitId!==info.conversationId))
    return skip('transcript-id-mismatch');
  if (source && (!bytes?.length || parsed.incomplete || !originalTurns))
    return skip('transcript-incomplete');
  const target = resolveSessionTarget(
    info.conversationId,
    workspacePaths,
    preferredNameSource,
    parsed.createdAt,
    { forceScanDuplicates: Boolean(options.forceScanDuplicates), originalCwd:parsed.cwd },
    ctx
  );

  if (!target) return skip('missing-project');
  if (target.skipped) return skip(target.reason);

  if (['context','output','temp'].some(n=>isSymlinkOrJunction(path.join(target.sessionDir,n))))
    throw Error('会话子目录为联接，停止写入');
  const contextDir = path.join(target.sessionDir, 'context');
  const outputDir = path.join(target.sessionDir, 'output');
  const tempDir = path.join(target.sessionDir, 'temp');
  const metaPath=path.join(contextDir,'元数据.json'),rawFile=path.join(contextDir,'transcript.jsonl');
  if (info.sourceDir) {
    for (const d of [path.join(outputDir,'artifacts'),path.join(contextDir,'uploads'),
        ...['steps','tasks','scratch'].map(n=>path.join(tempDir,n))]) regularDir(d);
  }
  const prevMeta=readJsonSafe(metaPath,{});
  const old=fs.lstatSync(rawFile,{throwIfNoEntry:false});
  const turns=parsed.turns.filter(t=>t.role==='user').length;
  const mdPath=path.join(contextDir,'对话记录.md');
  if (old && !old.isFile() || isSymlinkOrJunction(mdPath)) throw Error('会话记录文件类型异常');
  if ((!bytes && (old || fs.existsSync(mdPath))) || turns < (prevMeta.turnCount || 0) ||
      (old && bytes && bytes.length<old.size)) return skip('transcript-regressed');
  ensureDir(contextDir);
  ensureDir(outputDir);
  ensureDir(tempDir);
  if (target.commitMapping) {
    // 先写足够找回该会话的归属信息，复制失败也可以按 ID 重试。
    writeJsonAtomic(metaPath,{agent:ctx.agentName,agentKey:ctx.agentKey,conversationId:info.conversationId},{skipBackup:true});
    target.commitMapping();
  }
  if (bytes && (!old || old.size!==bytes.length || !fs.readFileSync(rawFile).equals(bytes)))
    replaceRecord(rawFile,bytes);
  if (info.sourceDir) {
    syncDirIncremental(
      path.join(info.sourceDir, '.user_uploaded'),
      path.join(contextDir, 'uploads')
    );
  }

  const nowIso = new Date().toISOString();
  const normalizedMetaTitle = /^#?\s*Files mentioned by the user\b/i.test(resolvedTitle)
    ? cleanPromptForSessionName(resolvedTitle)
    : resolvedTitle;
  const meta = {
    agent: prevMeta.agent || ctx.agentName,
    agentKey: prevMeta.agentKey || ctx.agentKey,
    conversationId: info.conversationId,
    title: normalizedMetaTitle || prevMeta.title || target.sessionName || '',
    projectName: target.containerName,
    isSharedProject: target.isSharedProject,
    sessionName: target.sessionName,
    workspacePaths: workspacePaths.length > 0 ? workspacePaths : prevMeta.workspacePaths || [],
    sourceDir: info.sourceDir || prevMeta.sourceDir || '',
    sourceTranscriptPath: info.transcriptPath || prevMeta.sourceTranscriptPath || '',
    createdAt: parsed.createdAt || prevMeta.createdAt || nowIso,
    updatedAt: nowIso,
    turnCount: parsed.turns.filter((t) => t.role === 'user').length,
  };
  writeJsonAtomic(metaPath, meta, { skipBackup: true });
  // 客户端重新同步同一会话后解除本地副本保护。
  const held = path.join(target.sessionDir,'.awo-restored.json');
  if (fs.lstatSync(held,{throwIfNoEntry:false})?.isFile()) {
    const h = readJsonSafe(held,null);
    if (h?.agentKey === ctx.agentKey && h.conversationId === info.conversationId &&
        h.originalPath === target.sessionDir) fs.unlinkSync(held);
  }

  if (parsed.turns.length > 0) {
    const nextMd = buildConversationMarkdown(meta, parsed, ctx);
    const prevMd = fs.existsSync(mdPath) ? fs.readFileSync(mdPath, 'utf8') : '';
    if (prevMd !== nextMd) {
      replaceRecord(mdPath,nextMd);
    }
  }

  // 2. output/artifacts/
  if (info.sourceDir && fs.existsSync(info.sourceDir)) {
    for (const entry of fs.readdirSync(info.sourceDir, { withFileTypes: true })) {
      if (ctx.ignoredSourceEntries.has(entry.name) || entry.name.startsWith('.')) continue;
      const srcPath = path.join(info.sourceDir, entry.name);
      const destPath = path.join(outputDir, 'artifacts', entry.name);
      if (entry.isDirectory()) syncDirIncremental(srcPath, destPath);
      else if (entry.isFile()) copyFileIfChanged(srcPath, destPath);
    }
  }

  // 3. temp/
  if (info.transcriptFullPath && fs.existsSync(info.transcriptFullPath)) {
    const full=path.join(tempDir,'transcript_full.jsonl');
    const prior=fs.lstatSync(full,{throwIfNoEntry:false});
    const next=fs.lstatSync(info.transcriptFullPath);
    if (next.isFile() && next.size && (!prior || (prior.isFile() && next.size>=prior.size))) {
      const data=fs.readFileSync(info.transcriptFullPath);
      if (data.length===next.size && (!prior || prior.size!==next.size || !data.equals(fs.readFileSync(full))))
        replaceRecord(full,data);
    }
  }
  if (info.sourceDir) {
    syncDirIncremental(
      path.join(info.sourceDir, '.system_generated', 'steps'),
      path.join(tempDir, 'steps'),
      copyFileIfChanged,
      { bestEffort: true }
    );
    syncDirIncremental(
      path.join(info.sourceDir, '.system_generated', 'tasks'),
      path.join(tempDir, 'tasks'),
      copyFileIfChanged,
      { bestEffort: true }
    );
    syncDirIncremental(
      path.join(info.sourceDir, 'scratch'),
      path.join(tempDir, 'scratch'),
      copyFileIfChanged,
      {
        bestEffort: true,
        skipDirs: SCRATCH_SKIP_DIRS,
        skipExts: SCRATCH_SKIP_EXTS,
        maxFileBytes: SCRATCH_MAX_FILE_BYTES,
      }
    );
  }

  const scan=new Map();
  // 4. 若归属于顶层多 AI 共享项目，自动刷新《项目索引.json》与初始化《协作日志.md》表头
  if (target.isSharedProject) {
    try {
      refreshSharedProjectIndex(path.dirname(target.sessionDir), target.containerName,
        options.forceScanDuplicates || ctx.backgroundMaintenance ? null : path.basename(target.sessionDir),scan);
    } catch (idxErr) {
      logError(idxErr, 'REFRESH_PROJECT_INDEX', ctx);
    }
  }

  // 5. 顺带执行本客户端专属 B1 会话镜像归档检查 + 跨 Agent 共享项目双向注册/整项目删除归档
  if (!options.skipAutoPrune) {
    try {
      pruneClientDeletedSessionsUnlocked(info.conversationId, ctx,scan);
    } catch (pruneErr) {
      logError(pruneErr, 'AUTO_PRUNE_DELETED', ctx);
    }
    runLinkedProjectSync(ctx, { silentLockTimeout: Boolean(options.silentLockTimeout) });
  }

  return {
    agentKey: ctx.agentKey,
    conversationId: info.conversationId,
    containerName: target.containerName,
    isSharedProject: target.isSharedProject,
    sessionDir: target.sessionDir,
    turns: meta.turnCount,
  };
}

function syncOneSession(rawPayload, options = {}, ctx = CONFIG) {
  return withFileLock(ctx.lockFile,()=>withCodexSnapshot(ctx,local=>
    syncOneSessionUnlocked(rawPayload,options,local)),ctx);
}

// ===================== 历史批量同步 --all =====================

function runLinkedProjectSync(ctx = CONFIG, opts = {}) {
  try {
    const projSyncCandidate = fs.existsSync(path.join(__dirname, 'sync-projects.cjs'))
      ? path.join(__dirname, 'sync-projects.cjs')
      : path.join(__dirname, 'sync-projects-template.cjs');
    if (fs.existsSync(projSyncCandidate)) {
      const projSync = require(projSyncCandidate);
      return projSync.syncSharedProjects({codexSnapshot:ctx.codexSnapshot});
    }
  } catch (err) {
    if (!(opts.silentLockTimeout && err?.code === 'LOCK_TIMEOUT')) {
      logError(err, 'LINKED_PROJECT_SYNC', ctx);
    }
  }
  return null;
}

function syncSingleSessionById(sessionId, ctx = CONFIG) {
  if (!sessionId || typeof sessionId !== 'string') throw Error('请指定会话 ID');
  const id = sessionId.trim();
  let payload = { conversationId: id };
  if (ctx.agentKey === 'codex') {
    const summary = querySingleCodexSummary(id, ctx);
    let transcriptPath = summary?.rolloutPath && fs.existsSync(summary.rolloutPath) ? summary.rolloutPath : '';
    if (!transcriptPath && fs.existsSync(ctx.sourceSessionsRoot)) {
      const hit = collectJsonlFilesRecursive(ctx.sourceSessionsRoot).find(f => path.basename(f).includes(id));
      if (hit) transcriptPath = hit;
    }
    if (!transcriptPath) throw Error('未找到指定 Codex 会话日志 ' + id);
    const meta = extractSessionMetaFromJsonl(transcriptPath);
    payload = {
      conversationId: id,
      transcriptPath,
      cwd: meta.cwd || summary?.cwd || '',
      title: summary?.title || '',
    };
  } else if (ctx.agentKey === 'antigravity') {
    const dir = path.join(ctx.sourceSessionsRoot, id);
    if (!fs.existsSync(dir)) throw Error('未找到指定 Antigravity 会话目录 ' + id);
    payload = { conversationId: id, artifactDirectoryPath: dir };
  } else if (ctx.sourceSessionsRoot && fs.existsSync(ctx.sourceSessionsRoot)) {
    const hit = collectJsonlFilesRecursive(ctx.sourceSessionsRoot).find(f => path.basename(f).includes(id));
    if (!hit) throw Error('未找到指定会话日志 ' + id);
    const meta = extractSessionMetaFromJsonl(hit);
    payload = { conversationId: id, transcriptPath: hit, cwd: meta.cwd || '' };
  }
  return syncOneSession(payload, { forceScanDuplicates: true, skipAutoPrune: true }, ctx);
}

function collectJsonlFilesRecursive(rootDir, maxDepth = 5, curDepth = 0) {
  const files = [];
  if (curDepth > maxDepth || !rootDir || !fs.existsSync(rootDir)) return files;
  for (const entry of fs.readdirSync(rootDir, { withFileTypes: true })) {
    if (entry.name === '.system_generated' || entry.name === 'subagents') continue;
    const full = path.join(rootDir, entry.name);
    if (isSymlinkOrJunction(full)) continue;
    if (entry.isDirectory()) {
      files.push(...collectJsonlFilesRecursive(full, maxDepth, curDepth + 1));
    } else if (
      entry.isFile() &&
      ((entry.name.endsWith('.jsonl') &&
        !entry.name.endsWith('_full.jsonl') &&
        entry.name !== 'session_index.jsonl') ||
        entry.name.endsWith('.jsonl.zstd'))
    ) {
      files.push(full);
    }
  }
  return files;
}

function extractSessionMetaFromJsonl(filePath) {
  let id = '';
  let cwd = '';
  let isSubagent = false;
  try {
    const lines = readTranscriptLines(filePath);
    for (let i = 0; i < Math.min(lines.length, 15); i++) {
      const l = lines[i].trim();
      if (!l) continue;
      const obj = JSON.parse(l);
      if (!id) {
        const candidateId =
          obj.conversationId ||
          obj.session_id ||
          obj.sessionId ||
          (obj.type === 'session' && obj.id) ||
          (obj.payload && (obj.payload.id || obj.payload.session_id));
        if (candidateId && typeof candidateId === 'string') id = candidateId;
      }
      if (!cwd) {
        const candidateCwd =
          obj.cwd ||
          (obj.payload && obj.payload.cwd) ||
          (obj.payload &&
            Array.isArray(obj.payload.runtime_workspace_roots) &&
            obj.payload.runtime_workspace_roots[0]);
        if (candidateCwd && typeof candidateCwd === 'string') {
          cwd = candidateCwd.replace(/^\\\\\?\\/, '');
        }
      }
      if (
        obj.isSidechain === true ||
        (obj.payload && obj.payload.is_subagent === true) ||
        (obj.type === 'session' && Number(obj.delegationDepth || 0) > 0)
      ) {
        isSubagent = true;
      }
      if (id && cwd) break;
    }
  } catch (_) {}
  if (!id) {
    if (filePath.endsWith('.jsonl.zstd')) {
      id = path.basename(path.dirname(filePath));
    } else {
      const base = path.basename(filePath, '.jsonl');
      const uuidMatch = base.match(/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/i);
      id = uuidMatch ? uuidMatch[0] : base;
    }
  }
  return { id, cwd, isSubagent };
}

function extractSessionIdFromJsonl(filePath) {
  return extractSessionMetaFromJsonl(filePath).id;
}

function syncAllHistory(ctx = CONFIG) {
  ensureDir(ctx.projectRoot);
  ensureDir(path.join(ctx.projectRoot, ctx.bucketDirName));
  if (!ctx.sourceSessionsRoot || !fs.existsSync(ctx.sourceSessionsRoot)) {
    console.log('未找到原始会话目录:', ctx.sourceSessionsRoot);
    return { syncedCount: 0, skippedSubagents: [], results: [] };
  }

  const agySummaries = ctx.agentKey === 'antigravity' ? loadAntigravitySummariesMap(ctx) : new Map();
  const brainSubagentIds =
    ctx.agentKey === 'antigravity' ? collectSubagentIdsFromBrain(ctx.sourceSessionsRoot) : new Set();
  const codexMetaMap = ctx.agentKey === 'codex' ? loadCodexSessionMetaMap(ctx) : new Map();

  const results = [];
  const skippedSubagents = [];
  const skippedMissingProjects = [], protectedSessions=[];
  const handledDirs = new Set();

  return withFileLock(
    ctx.lockFile,
    () => {
      // 模式 A：Antigravity brain/<uuid>
      for (const entry of fs.readdirSync(ctx.sourceSessionsRoot, { withFileTypes: true })) {
        if (!entry.isDirectory()) continue;
        const subDir = path.join(ctx.sourceSessionsRoot, entry.name);
        const agyTranscript = path.join(subDir, '.system_generated', 'logs', 'transcript.jsonl');
        if (!fs.existsSync(agyTranscript)) continue;

        handledDirs.add(subDir);
        const summaryInfo = agySummaries.get(entry.name) || null;
        if (
          brainSubagentIds.has(entry.name) ||
          (summaryInfo && (summaryInfo.parentConversationId || summaryInfo.nestingDepth > 0))
        ) {
          skippedSubagents.push(entry.name);
          continue;
        }

        const res = syncOneSessionUnlocked(
          {
            conversationId: entry.name,
            artifactDirectoryPath: subDir,
            transcriptPath: agyTranscript,
            title: summaryInfo ? summaryInfo.title : '',
            workspacePaths: summaryInfo ? summaryInfo.workspacePaths : [],
          },
          { summaryInfo, forceScanDuplicates: true, skipAutoPrune: true },
          ctx
        );
        if (res?.reason === 'missing-project') skippedMissingProjects.push(res.conversationId);
        else if (res?.skipped && !res.reason.startsWith('subagent')) protectedSessions.push({id:res.conversationId,reason:res.reason});
        else if (res && res.skipped) skippedSubagents.push(entry.name);
        else if (res) results.push(res);
      }

      // 模式 B：递归 .jsonl（Codex / Claude Code）
      for (const entry of fs.readdirSync(ctx.sourceSessionsRoot, { withFileTypes: true })) {
        const full = path.join(ctx.sourceSessionsRoot, entry.name);
        if (entry.isDirectory() && handledDirs.has(full)) continue;
        const jsonlList = entry.isDirectory()
          ? collectJsonlFilesRecursive(full)
          : entry.isFile() &&
              entry.name.endsWith('.jsonl') &&
              entry.name !== 'session_index.jsonl'
            ? [full]
            : [];
        for (const jf of jsonlList) {
          const meta = extractSessionMetaFromJsonl(jf);
          if (meta.isSubagent) {
            skippedSubagents.push(meta.id);
            continue;
          }
          const codexMeta = codexMetaMap.get(meta.id);
          const cwd = meta.cwd || (codexMeta && codexMeta.cwd) || '';
          const title = (codexMeta && codexMeta.title) || '';
          const res = syncOneSessionUnlocked(
            {
              conversationId: meta.id,
              transcriptPath: jf,
              cwd,
              title,
            },
            { forceScanDuplicates: true, skipAutoPrune: true },
            ctx
          );
          if (res?.reason === 'missing-project') skippedMissingProjects.push(res.conversationId);
          else if (res?.skipped && !res.reason.startsWith('subagent')) protectedSessions.push({id:res.conversationId,reason:res.reason});
          else if (res && res.skipped) skippedSubagents.push(meta.id);
          else if (res) results.push(res);
        }
      }

      const pruneRes = pruneClientDeletedSessionsUnlocked('', ctx);

      const output = {
        version: SCRIPT_VERSION,
        agentKey: ctx.agentKey,
        syncedCount: results.length,
        skippedMissingProjects,protectedSessions,
        skippedSubagentsCount: skippedSubagents.length,
        skippedSubagents,
        prunedDeleted: pruneRes,
        results,
      };
      console.log(JSON.stringify(output, null, 2));
      return output;
    },
    ctx
  );
}

// ===================== B1 跨端安全隔离镜像归档 + 7 天过期自动清理 =====================

function collectLiveClientSessionIds(ctx = CONFIG) {
  const ids = new Set();

  if (ctx.agentKey === 'antigravity') {
    const agyAppRoot = path.dirname(ctx.sourceSessionsRoot);
    const brainExists = !!ctx.sourceSessionsRoot && regularDir(ctx.sourceSessionsRoot);
    const sources=[fileIdentity(ctx.sourceSessionsRoot)];
    if (brainExists) {
      for (const e of fs.readdirSync(ctx.sourceSessionsRoot, { withFileTypes: true })) {
        if (e.isDirectory() && e.name !== 'tempmediaStorage') ids.add(e.name);
      }
    }
    for (const sub of ['conversations', 'conversations_archive']) {
      const d = path.join(agyAppRoot, sub);
      sources.push(fileIdentity(d));
      if (!regularDir(d)) continue;
      for (const f of fs.readdirSync(d)) {
        if (f.endsWith('.db')) ids.add(path.basename(f, '.db'));
      }
    }
    if (fs.existsSync(ctx.antigravitySummaryDb)) {
      const summary=withReadOnlySqliteCopy(ctx.antigravitySummaryDb,
        db=>db.prepare('SELECT conversation_id FROM conversation_summaries').all());
      if (!summary) return {reliable:false,ids};
      for (const row of summary) if(row.conversation_id) ids.add(row.conversation_id);
    }
    sources.push(fileIdentity(ctx.antigravitySummaryDb));
    return {reliable:brainExists && ids.size>0,ids,source:sources.join('/')};
  }

  if (ctx.agentKey === 'codex') {
    const sessExists = Boolean(ctx.sourceSessionsRoot && fs.existsSync(ctx.sourceSessionsRoot));
    const sqlitePath = path.join(ctx.codexHome, 'state_5.sqlite');
    let sqliteQueried = false;
    if (fs.existsSync(sqlitePath)) {
      codexRead(ctx, (db) => {
        const rows = db.prepare('SELECT id FROM threads').all();
        sqliteQueried = true;
        for (const r of rows) {
          if (r && r.id) ids.add(r.id);
        }
      });
    }
    if (fs.existsSync(sqlitePath) && !sqliteQueried) return {reliable:false,ids};
    if (!sqliteQueried && sessExists) {
      for (const jf of collectJsonlFilesRecursive(ctx.sourceSessionsRoot)) {
        const sid = extractSessionIdFromJsonl(jf);
        if (sid) ids.add(sid);
      }
    }
    const source = sqliteQueried ? 'sqlite/' + fileIdentity(sqlitePath) : fileIdentity(ctx.sourceSessionsRoot);
    return { reliable: (sqliteQueried || sessExists) && ids.size > 0 && source !== 'sqlite/', ids, source };
  }

  if (!ctx.sourceSessionsRoot || !fs.existsSync(ctx.sourceSessionsRoot)) {
    return { reliable: false, ids };
  }
  for (const jf of collectJsonlFilesRecursive(ctx.sourceSessionsRoot)) {
    const sid = extractSessionIdFromJsonl(jf);
    if (sid) ids.add(sid);
  }
  return { reliable: ids.size > 0, ids };
}

/**
 * 判断某个会话目录的 元数据.json 是否明确归属于当前客户端 ctx（跨端隔离铁律：归属不明或属于其他 AI 时一律返回 false）
 */
function doesMetadataBelongToAgent(meta, ctx = CONFIG) {
  if (!meta || typeof meta !== 'object') return false;
  if (meta.agentKey && normalizeAgentKeyAlias(meta.agentKey) !== ctx.agentKey) return false;
  if (!meta.agent && meta.agentKey) return true;
  if (meta.agent && typeof meta.agent === 'string') {
    const mLower = meta.agent.trim().toLowerCase();
    return (
      mLower === ctx.agentName.toLowerCase() ||
      mLower === ctx.bucketDirName.toLowerCase() ||
      mLower === ctx.agentKey
    );
  }
  return false;
}

function safeSegment(s) {
  return typeof s === 'string' && s.length > 0 && !/[\\/:*?"<>|\x00-\x1f]|[. ]$/.test(s);
}
function regularDir(dir) {
  const st = fs.lstatSync(dir, {throwIfNoEntry:false});
  if (st && !st.isDirectory()) throw Error('目录类型异常或存在联接');
  return Boolean(st);
}
function checkBin(ctx) {
  for (const d of [ctx.archiveDir, path.dirname(ctx.deletedArchiveDir), ctx.deletedArchiveDir]) regularDir(d);
}
function sessionOwner(dir, id, ctx) {
  const context = path.join(dir, 'context');
  const file = path.join(context, '元数据.json');
  if (!regularDir(context) || !fs.lstatSync(file,{throwIfNoEntry:false})?.isFile()) return false;
  const m = readJsonSafe(file,null);
  return typeof id === 'string' && !!id && (m?.conversationId || m?.id || m?.threadId) === id &&
    doesMetadataBelongToAgent(m,ctx);
}
function sessionPath(ctx, parent, name) {
  if (!safeSegment(parent) || !safeSegment(name) || parent.startsWith('.') ||
      !(parent === ctx.bucketDirName || isSharedProjectDirName(parent,ctx))) throw Error('会话位置异常');
  return path.join(ctx.projectRoot,parent,name);
}
function inspectDeleted(name, ctx, days = ctx.deletedRetentionDays) {
  checkBin(ctx);
  if (!safeSegment(name)) throw Error('非法归档目录');
  const dir = path.join(ctx.deletedArchiveDir,name);
  const marker = path.join(dir,'.deleted-meta.json');
  if (!regularDir(dir) || !fs.lstatSync(marker)?.isFile()) throw Error('归档标记缺失');
  const m = readJsonSafe(marker,null);
  if (!m || m.agentKey !== ctx.agentKey || m.agent !== ctx.agentName ||
      !sessionOwner(dir,m.conversationId,ctx) ||
      sessionPath(ctx,m.containerName,m.sessionName) !== m.originalPath) throw Error('归档归属或路径不符');
  const suffix = '_' + m.containerName + '__' + m.sessionName;
  const stamp = name.slice(0,24).replace(/T(\d\d)-(\d\d)-(\d\d)-/, 'T$1:$2:$3.');
  const created = Date.parse(stamp), start = Date.parse(m.deletedDetectedAt), end = Date.parse(m.purgeAfter);
  if (!name.endsWith(suffix) || !/^(_\d+)?$/.test(name.slice(24,-suffix.length)) ||
      !(created > 0 && start >= created && start - created < 60000 && m.retentionDays > 0 &&
        end >= start + m.retentionDays * 86400000 && Number.isFinite(days) && days > 0))
    throw Error('归档时间或名称异常');
  return {dir,marker,m,expires:Math.max(end,start + days * 86400000)};
}
// 旧版按客户端、项目、会话三级存放。仅识别并展示，禁止自动删除或套用新版恢复路径。
function legacyArchive(name,ctx) {
  const dir = path.join(ctx.deletedArchiveDir,name);
  const marker = path.join(dir,'.deleted-meta.json');
  const context = path.join(dir,'context');
  const file = path.join(context,'元数据.json');
  if (!regularDir(dir) || !regularDir(context) || !fs.lstatSync(marker)?.isFile() ||
      !fs.lstatSync(file)?.isFile()) return false;
  const m = readJsonSafe(marker,null), v = readJsonSafe(file,null);
  if (!m || !v || ['agent','agentKey','containerName'].some(k=>Object.hasOwn(m,k)) ||
      !safeSegment(m.projectName) || !safeSegment(m.sessionName) ||
      !m.conversationId || m.conversationId !== v.conversationId ||
      v.projectName !== m.projectName || v.sessionName !== m.sessionName ||
      !name.endsWith('_'+m.projectName+'__'+m.sessionName) ||
      m.originalPath !== path.join(ctx.projectRoot,ctx.bucketDirName,m.projectName,m.sessionName) ||
      !(Date.parse(m.purgeAfter) > Date.parse(m.deletedDetectedAt))) return false;
  return doesMetadataBelongToAgent(v,ctx) ||
    (ctx.agentKey === 'antigravity' && !v.agent && !v.agentKey && !!v.brainDir);
}
function sessionBin(ctx, purge = false, days = ctx.deletedRetentionDays) {
  checkBin(ctx);
  const items = [], invalid = [], legacy = [], purged = [];
  if (fs.existsSync(ctx.deletedArchiveDir)) {
    for (const entry of fs.readdirSync(ctx.deletedArchiveDir,{withFileTypes:true})) {
      const name = entry.name;
      try {
        const {dir,m,expires} = inspectDeleted(name,ctx,days);
        const remaining = Math.max(0,expires-Date.now());
        if (purge && !remaining && !m.legacySource) {
          fs.rmSync(dir,{recursive:true,force:false});
          events.record(path.join(ctx.projectRoot,'_tools'),'purge-session',ctx.agentKey,name);
          purged.push(name);
          logMergeInfo('清理到期会话归档 ' + name,ctx);
        } else items.push({name,protected:!!m.legacySource,conversationId:m.conversationId,originalPath:m.originalPath,
          purgeAfter:new Date(expires).toISOString(), remainingHours:Math.ceil(remaining/3600000)});
      } catch (_) {
        try { if (legacyArchive(name,ctx)) { legacy.push(name); continue; } } catch (_) {}
        invalid.push(name);
      }
    }
  }
  return {agent:ctx.agentKey,items,invalid,legacy,purged};
}
function purgeExpiredDeletedArchives(retentionDays = CONFIG.deletedRetentionDays, ctx = CONFIG) {
  return sessionBin(ctx,true,retentionDays).purged;
}
// 迁移只生成独立新版副本，原档保留。副本受保护，不因原始日期过期而清除。
function migrateLegacy(name,ctx,apply) {
  checkBin(ctx);
  if(!safeSegment(name)||!legacyArchive(name,ctx))throw Error('非可识别的旧档');
  const dir=path.join(ctx.deletedArchiveDir,name);
  const m=readJsonSafe(path.join(dir,'.deleted-meta.json'),null);
  const meta=readJsonSafe(path.join(dir,'context','元数据.json'),null);
  if((meta.agentKey && meta.agentKey!==ctx.agentKey) ||
     (meta.agent && !doesMetadataBelongToAgent({agent:meta.agent},ctx)))throw Error('归属冲突');
  const originalPath=sessionPath(ctx,m.projectName,m.sessionName);
  const blocked=[];
  if(!regularDir(path.dirname(originalPath)))blocked.push('原项目不存在');
  if(fs.lstatSync(originalPath,{throwIfNoEntry:false}))blocked.push('目标已占用');
  const map=fs.existsSync(ctx.mapFile)?JSON.parse(fs.readFileSync(ctx.mapFile,'utf8').replace(/^\uFEFF/,'')):{};
  if(m.conversationId in map || findAllSessionsByMetadata(m.conversationId,ctx).length)blocked.push('会话已存在');
  for(const item of sessionBin(ctx).items)if(item.conversationId===m.conversationId)blocked.push('已有新版归档');
  const result={name,originalPath,blocked,migrated:false};
  if(!apply)return result;
  if(blocked.length)throw Error('迁移条件不满足');
  function validate(d) {
    for(const e of fs.readdirSync(d,{withFileTypes:true})){
      if(e.isDirectory())validate(path.join(d,e.name));
      else if(!e.isFile())throw Error('归档中存在联接或特殊文件');
    }
  }
  validate(dir);
  const start=Date.now(),stamp=new Date(start).toISOString();
  const next=stamp.replace(/[:.]/g,'-')+'_'+m.projectName+'__'+m.sessionName;
  const dest=path.join(ctx.deletedArchiveDir,next);
  const temp=path.join(ctx.deletedArchiveDir,'.migration-'+require('node:crypto').randomUUID());
  if(fs.lstatSync(dest,{throwIfNoEntry:false}))throw Error('目标重名');
  fs.cpSync(dir,temp,{recursive:true,force:false,errorOnExist:true,verbatimSymlinks:true});
  validate(temp);
  const fields={agent:ctx.agentName,agentKey:ctx.agentKey};
  writeJsonAtomic(path.join(temp,'context','元数据.json'),{...meta,...fields},{skipBackup:true});
  writeJsonAtomic(path.join(temp,'.deleted-meta.json'),{...m,...fields,containerName:m.projectName,originalPath,
    legacySource:name,deletedDetectedAt:stamp,retentionDays:ctx.deletedRetentionDays,
    purgeAfter:new Date(start+ctx.deletedRetentionDays*86400000).toISOString()},{skipBackup:true});
  fs.renameSync(temp,dest);
  inspectDeleted(next,ctx);
  events.record(path.join(ctx.projectRoot,'_tools'),'migrate-session',ctx.agentKey,next);
  return {...result,migrated:true,archive:next};
}

function upgradeLegacy(ctx) {
  const result={copied:0,held:0,existing:0};
  for(const name of sessionBin(ctx).legacy){
    try{
      const dir=path.join(ctx.deletedArchiveDir,name);
      const m=readJsonSafe(path.join(dir,'context','元数据.json'),null);
      if(!m.agent && (typeof m.brainDir!=='string'||path.basename(m.brainDir)!==m.conversationId)){
        result.held++;continue;
      }
      const plan=migrateLegacy(name,ctx,false);
      if(plan.blocked.length){
        if(plan.blocked.includes('已有新版归档')||plan.blocked.includes('会话已存在'))result.existing++;
        else result.held++;
        continue;
      }
      migrateLegacy(name,ctx,true);
      result.copied++;
    }catch(_){result.held++;}
  }
  return result;
}


function restoreSession(name,ctx,apply) {
  const {dir,m,marker} = inspectDeleted(name,ctx);
  const dest = m.originalPath;
  if (!regularDir(path.dirname(dest)) || fs.lstatSync(dest,{throwIfNoEntry:false}))
    throw Error('父目录不存在或原位置已占用');
  const map = fs.existsSync(ctx.mapFile) ? JSON.parse(fs.readFileSync(ctx.mapFile,'utf8').replace(/^\uFEFF/,'')) : {};
  if (!map || typeof map !== 'object' || Array.isArray(map) || (!fs.existsSync(ctx.mapFile) && fs.existsSync(ctx.mapFile+'.bak')) ||
      m.conversationId in map || findAllSessionsByMetadata(m.conversationId,ctx).length)
    throw Error('映射或会话冲突，请先核查');
  const hold = path.join(dir,'.awo-restored.json');
  if (fs.lstatSync(hold,{throwIfNoEntry:false})) throw Error('已存在恢复标记');
  if (apply) {
    fs.renameSync(marker,hold);
    let moved = false;
    try {
      fs.renameSync(dir,dest);
      moved = true;
      map[m.conversationId] = dest;
      writeJsonAtomic(ctx.mapFile,map);
    } catch (err) {
      if (moved) fs.renameSync(dest,dir);
      fs.renameSync(hold,marker);
      throw err;
    }
    if (isSharedProjectDirName(m.containerName,ctx)) refreshSharedProjectIndex(path.dirname(dest),m.containerName);
    events.record(path.join(ctx.projectRoot,'_tools'),'restore-session',ctx.agentKey,name);
    logMergeInfo('已恢复工作区会话副本 ' + dest,ctx);
  }
  return {restored:apply,originalPath:dest,conversationId:m.conversationId};
}

// 只在本端确认见过的会话消失后才计时。换库、批量缺失或整项目恢复时丢弃旧删除依据。
function* sessionMetadata(dir) {
  for(const entry of fs.readdirSync(dir,{withFileTypes:true})) {
    if (!entry.isDirectory() || entry.isSymbolicLink()) continue;
    const d=path.join(dir,entry.name),context=path.join(d,'context'),file=path.join(context,'元数据.json');
    if (fs.lstatSync(context,{throwIfNoEntry:false})?.isDirectory() &&
        fs.lstatSync(file,{throwIfNoEntry:false})?.isFile()) yield [d,readJsonSafe(file,null)];
  }
}
function reviewSessions(ctx,live,active,checkFile,scan) {
  const raw = readJsonSafe(checkFile,null);
  const previous = raw?.version === 1 ? raw : {};
  const history = projectHistory(ctx);
  const checks = Object.create(null);
  const candidates = [];
  const seen = new Set();
  const source = live.source || fileIdentity(ctx.sourceSessionsRoot);
  const continuity = source && previous.source === source && Array.isArray(previous.anchors) &&
    previous.anchors.some(id=>live.ids.has(id)) && live.ids.size >= previous.count-1;
  const now = Date.now();
  let held = 0;
  // 只在出现候选时核对原始及客户端归档日志，避免把客户端的“收起”视作删除。
  let localIds;
  function presentElsewhere(id) {
    if(ctx.agentKey!=='codex') return false;
    if(!localIds) {
      localIds=new Set();
      const roots=[path.join(ctx.codexHome,'archived_sessions')];
      if(live.source?.startsWith('sqlite/')) roots.push(ctx.sourceSessionsRoot);
      for(const root of roots) {
        if (!regularDir(root)) continue;
        for(const f of collectJsonlFilesRecursive(root)) {
          const match=path.basename(f).match(/([a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12})\.jsonl(?:\.zstd)?$/i);
          localIds.add(match ? match[1] : extractSessionIdFromJsonl(f));
        }
      }
    }
    return localIds.has(id);
  }
  for (const parent of fs.readdirSync(ctx.projectRoot,{withFileTypes:true})) {
    const container = parent.name;
    if (!parent.isDirectory() || parent.isSymbolicLink() ||
        !(container === ctx.bucketDirName || isSharedProjectDirName(container,ctx))) continue;
    const dir = path.join(ctx.projectRoot,container);
    const epoch = fileIdentity(dir) + '/' + (history[container.toLowerCase()]?.token || '');
    for (const [sessionDir,m] of scan?.get(dir) || sessionMetadata(dir)) {
      const id = m?.conversationId || m?.id || m?.threadId;
      if (typeof id !== 'string' || !id || !doesMetadataBelongToAgent(m,ctx)) continue;
      if (seen.has(id)) { delete checks[id]; continue; }
      seen.add(id);
      const identity = epoch + '/' + fileIdentity(sessionDir);
      if (live.ids.has(id)) { checks[id]={identity}; continue; }
      const old = continuity && Object.hasOwn(previous.checks || {},id) && previous.checks[id];
      if (!old || old.identity !== identity || active === id || presentElsewhere(id) ||
          fs.lstatSync(path.join(sessionDir,'.awo-restored.json'),{throwIfNoEntry:false})) {
        held++;
        continue;
      }
      const since = Number.isSafeInteger(old.since) && old.since>0 && old.since<=now ? old.since : now;
      checks[id] = {identity,since};
      candidates.push({id,sessionDir,since,identity});
    }
  }
  const confirmed = [];
  for (const item of candidates) {
    if (candidates.length !== 1 || !checks[item.id]) {
      held++;
      delete checks[item.id];
    } else if (now-item.since >= 60000) confirmed.push(item);
  }
  const anchors=[];
  for (const id of live.ids) { anchors.push(id); if (anchors.length===16) break; }
  const state = {version:1,source,anchors,count:live.ids.size,checks,held};
  return {confirmed,held,save(){
    if (JSON.stringify(state)!==JSON.stringify(raw)) writeJsonAtomic(checkFile,state,{skipBackup:true});
  },checks};
}

function pruneClientDeletedSessionsUnlocked(activeConversationId = '', ctx = CONFIG,scan=null) {
  const checkFile = path.join(ctx.toolsDir,'session-checks',ctx.agentKey+'.json');
  if (isSymlinkOrJunction(path.dirname(checkFile)) || isSymlinkOrJunction(checkFile))
    throw Error('会话复核目录异常');
  const reset = () => {
    if (fs.existsSync(checkFile)) writeJsonAtomic(checkFile,{},{skipBackup:true});
  };
  let live;
  try { live = collectLiveClientSessionIds(ctx); }
  catch (e) { reset(); throw e; }
  const purgedExpired = purgeExpiredDeletedArchives(ctx.deletedRetentionDays, ctx);

  if (!live.reliable) {
    reset();
    return {
      agentKey: ctx.agentKey,
      skipped: true,
      reason: 'live-source-empty-or-unreadable-safeguard',
      archivedDeleted: [],
      purgedExpired,
    };
  }
  const review = reviewSessions(ctx,live,activeConversationId,checkFile,scan);

  const sessionMap = readStateJsonStrict(ctx.mapFile, {}, ctx);
  let mapDirty = false;
  const archivedDeleted = [];
  const touchedSharedProjects = new Set();

  const archiveOneDeletedDir = (convId, sessionDir, identity) => {
    if (!validSessionTarget(sessionDir,convId,ctx) ||
        (Object.hasOwn(sessionMap,convId) && !samePath(sessionMap[convId],sessionDir))) return;
    const parent = path.dirname(sessionDir);
    const epoch = projectHistory(ctx)[path.basename(parent).toLowerCase()]?.token || '';
    if (identity !== [fileIdentity(parent),epoch,fileIdentity(sessionDir)].join('/')) return;
    const containerName = path.basename(path.dirname(sessionDir));
    const sessionName = path.basename(sessionDir);
    if (sessionPath(ctx,containerName,sessionName) !== sessionDir ||
        !regularDir(path.dirname(sessionDir)) || !sessionOwner(sessionDir,convId,ctx) ||
        fs.lstatSync(path.join(sessionDir,'.awo-restored.json'),{throwIfNoEntry:false}) ||
        fs.lstatSync(path.join(sessionDir,'.deleted-meta.json'),{throwIfNoEntry:false})) return;
    checkBin(ctx);
    ensureDir(ctx.deletedArchiveDir);
    const stamp = new Date().toISOString().replace(/[:.]/g, '-');
    let destDir = path.join(ctx.deletedArchiveDir, `${stamp}_${containerName}__${sessionName}`);
    let seq = 1;
    while (fs.existsSync(destDir)) {
      destDir = path.join(
        ctx.deletedArchiveDir,
        `${stamp}_${seq++}_${containerName}__${sessionName}`
      );
    }

    const nowIso = new Date().toISOString();
    const expireIso = new Date(
      Date.now() + ctx.deletedRetentionDays * 24 * 60 * 60 * 1000
    ).toISOString();
    fs.renameSync(sessionDir, destDir);
    if (isSharedProjectDirName(containerName, ctx)) {
      touchedSharedProjects.add(containerName);
    }

    try {
      writeJsonAtomic(
        path.join(destDir, '.deleted-meta.json'),
        {
          agent: ctx.agentName,
          agentKey: ctx.agentKey,
          conversationId: convId,
          originalPath: sessionDir,
          containerName,
          sessionName,
          deletedDetectedAt: nowIso,
          retentionDays: ctx.deletedRetentionDays,
          purgeAfter: expireIso,
        },
        { skipBackup: true }
      );
    } catch (err) { fs.renameSync(destDir,sessionDir); throw err; }

    if (Object.prototype.hasOwnProperty.call(sessionMap, convId)) {
      delete sessionMap[convId];
      mapDirty = true;
    }
    events.record(path.join(ctx.projectRoot,'_tools'),'archive-session',ctx.agentKey,path.basename(destDir));
    delete review.checks[convId];
    archivedDeleted.push({
      conversationId: convId,
      from: sessionDir,
      archivedTo: destDir,
      purgeAfter: expireIso,
    });
    logMergeInfo(
      `镜像归档客户端已删会话 (${ctx.deletedRetentionDays}天后自动清理): id=${convId}, from="${sessionDir}" -> "${destDir}"`,
      ctx
    );
  };

  for (const {id,sessionDir,identity} of review.confirmed) {
    if (ctx.agentKey==='codex') {
      const fresh=collectLiveClientSessionIds({...ctx,codexSnapshot:null});
      if (!fresh.reliable || fresh.source!==live.source || fresh.ids.has(id) || fresh.ids.size<live.ids.size) {
        delete review.checks[id];
        continue;
      }
    }
    archiveOneDeletedDir(id,sessionDir,identity);
  }
  review.save();

  if (mapDirty) {
    writeJsonAtomic(ctx.mapFile, sessionMap);
  }

  // 刷新被移除过会话的共享项目《项目索引.json》
  for (const projName of touchedSharedProjects) {
    try {
      refreshSharedProjectIndex(path.join(ctx.projectRoot, projName), projName);
    } catch (_) {}
  }

  return {
    agentKey: ctx.agentKey,
    retentionDays: ctx.deletedRetentionDays,
    deletedArchiveDir: ctx.deletedArchiveDir,
    held:review.held,
    pending:Object.values(review.checks).filter(v=>v.since).length,
    archivedDeletedCount: archivedDeleted.length,
    archivedDeleted,
    purgedExpiredCount: purgedExpired.length,
    purgedExpired,
  };
}

function pruneClientDeletedSessions(activeConversationId = '', ctx = CONFIG) {
  return withFileLock(
    ctx.lockFile,
    () => pruneClientDeletedSessionsUnlocked(activeConversationId, ctx),
    ctx
  );
}

// ===================== 存储体积报告 --report 与自检 --self-test =====================

function calcDirStats(dirPath, largeFilesOut = [], minLargeBytes = 1024 * 1024, inTemp = false) {
  let bytes = 0;
  let files = 0;
  if (!dirPath || !fs.existsSync(dirPath)) return { bytes, files };
  for (const entry of fs.readdirSync(dirPath, { withFileTypes: true })) {
    const full = path.join(dirPath, entry.name);
    if (isSymlinkOrJunction(full)) continue;
    if (entry.isDirectory()) {
      const sub = calcDirStats(
        full,
        largeFilesOut,
        minLargeBytes,
        inTemp || entry.name.toLowerCase() === 'temp'
      );
      bytes += sub.bytes;
      files += sub.files;
    } else if (entry.isFile()) {
      const st = fs.statSync(full);
      bytes += st.size;
      files += 1;
      if (inTemp && st.size >= minLargeBytes && Number.isFinite(minLargeBytes)) {
        largeFilesOut.push({
          path: full,
          sizeMB: Number((st.size / (1024 * 1024)).toFixed(2)),
          mtime: st.mtime.toISOString(),
        });
      }
    }
  }
  return { bytes, files };
}

function generateStorageReport(ctx = CONFIG) {
  const sharedProjects = [];
  const agentBuckets = [];
  const largeTempFiles = [];
  let totalBytes = 0;
  let totalSessions = 0;

  if (fs.existsSync(ctx.projectRoot)) {
    for (const pEntry of fs.readdirSync(ctx.projectRoot, { withFileTypes: true })) {
      if (!pEntry.isDirectory()) continue;
      const pLower = pEntry.name.toLowerCase();
      if (ctx.reservedLowerSet.has(pLower)) continue;
      const pPath = path.join(ctx.projectRoot, pEntry.name);
      if (isSymlinkOrJunction(pPath)) continue;

      const isShared = isSharedProjectDirName(pEntry.name, ctx);
      let sessionCount = 0;
      const agentsInContainer = new Set();

      for (const sEntry of fs.readdirSync(pPath, { withFileTypes: true })) {
        if (!sEntry.isDirectory()) continue;
        const sPath = path.join(pPath, sEntry.name);
        if (isSymlinkOrJunction(sPath)) continue;
        const meta = readJsonSafe(path.join(sPath, 'context', '元数据.json'), null);
        if (meta && (meta.conversationId || meta.id || meta.agent)) {
          sessionCount++;
          if (meta.agent) agentsInContainer.add(meta.agent);
        }
      }

      const st = calcDirStats(pPath, largeTempFiles, 1024 * 1024, false);
      totalBytes += st.bytes;
      totalSessions += sessionCount;

      const record = {
        name: pEntry.name,
        kind: isShared ? 'shared-project' : 'agent-bucket',
        sessions: sessionCount,
        agents: Array.from(agentsInContainer).sort(),
        files: st.files,
        sizeMB: Number((st.bytes / (1024 * 1024)).toFixed(2)),
      };
      if (isShared) sharedProjects.push(record);
      else agentBuckets.push(record);
    }
  }

  sharedProjects.sort((a, b) => b.sizeMB - a.sizeMB);
  agentBuckets.sort((a, b) => b.sizeMB - a.sizeMB);
  largeTempFiles.sort((a, b) => b.sizeMB - a.sizeMB);

  const archiveStats = calcDirStats(ctx.archiveDir, [], Infinity, false);
  const report = {
    version: SCRIPT_VERSION,
    projectRoot: ctx.projectRoot,
    note: '只读统计报告（不自动删除任何文件）',
    totalSessions,
    totalSizeMB: Number((totalBytes / (1024 * 1024)).toFixed(2)),
    archiveSizeMB: Number((archiveStats.bytes / (1024 * 1024)).toFixed(2)),
    sharedProjects,
    agentBuckets,
    largeTempFilesOver1MB: largeTempFiles.slice(0, 30),
  };
  console.log(JSON.stringify(report, null, 2));
  return report;
}

function runSelfTest(customFixturesDir) {
  const defaultFixtures = path.resolve(__dirname, '..', 'fixtures');
  const pluginSkillFixtures =
    path.join(process.env.AI_AGENT_PLUGIN_ROOT || path.join((path.basename(__dirname) === '_tools' ? path.resolve(__dirname, '../..') : path.join(require('node:os').homedir(), 'AgentHub')), 'Plugin'), 'skill', 'agent-hub', 'fixtures');
  const fixturesDir =
    customFixturesDir ||
    (fs.existsSync(defaultFixtures) ? defaultFixtures : pluginSkillFixtures);

  const failures = [];
  const checks = [];

  if (!fs.existsSync(fixturesDir)) {
    console.error(
      JSON.stringify({ ok: false, error: `Fixtures directory not found: ${fixturesDir}` }, null, 2)
    );
    process.exitCode = 1;
    return;
  }

  const expectedFixtures = [
    { file: 'antigravity.jsonl', expectTurns: 2, expectCwd: false },
    { file: 'codex.jsonl', expectTurns: 2, expectCwd: true },
    { file: 'claude.jsonl', expectTurns: 2, expectCwd: true },
  ];

  for (const item of expectedFixtures) {
    const fPath = path.join(fixturesDir, item.file);
    if (!fs.existsSync(fPath)) {
      failures.push(`Missing fixture file: ${fPath}`);
      continue;
    }
    const parsed = parseTranscript(fPath);
    if (parsed.turns.length < item.expectTurns) {
      failures.push(
        `${item.file}: expected >= ${item.expectTurns} turns, got ${parsed.turns.length}`
      );
    }
    if (!parsed.firstUserPrompt) {
      failures.push(`${item.file}: failed to extract firstUserPrompt`);
    }
    if (item.expectCwd && !parsed.cwd) {
      failures.push(`${item.file}: expected non-empty cwd`);
    }
    checks.push({
      fixture: item.file,
      turns: parsed.turns.length,
      sessionId: parsed.sessionId,
      cwd: parsed.cwd,
      firstUserPrompt: parsed.firstUserPrompt,
    });
  }

  // 验证 v3.0 路由分流器（共享项目 vs 客户端散聊桶）
  const agyCtx = buildRuntimeContext('antigravity');
  const codexCtx = buildRuntimeContext('codex');
  const rShared = resolveProjectOrBucket([path.join(agyCtx.projectRoot, 'STM32')], agyCtx);
  const rBucketEmpty = resolveProjectOrBucket([], codexCtx);
  const rBucketSelf = resolveProjectOrBucket([path.join(agyCtx.projectRoot, 'Antigravity')], agyCtx);
  if (!rShared.isSharedProject || rShared.containerName !== 'STM32') {
    failures.push('v3 route failed: STM32 should be recognized as shared project');
  }
  if (rBucketEmpty.isSharedProject || rBucketEmpty.containerName !== 'Codex') {
    failures.push('v3 route failed: empty workspace in codex should route to Codex bucket');
  }
  if (rBucketSelf.isSharedProject || rBucketSelf.containerName !== 'Antigravity') {
    failures.push('v3 route failed: Antigravity bucket workspace should not be shared project');
  }

  // 验证纯标题命名清洗器
  const dirtySamples = [
    '@[C:\\Demo\\output\\sample.md] 请检查示例文档',
    '【历史会话完整迁移归档】本会话是从「项目外」原会话完整复制迁入到当前项目，请继续跟进接口设计',
    '<USER_REQUEST>\nhttps://github.com/foo/bar 请帮我看看这个仓库的架构\n</USER_REQUEST>',
    '@[C:\\Users\\Example\\Desktop\\a.png]',
    'CON',
  ];
  const cleanedSamples = dirtySamples.map((s, idx) => ({
    raw: s,
    cleaned: sanitizeFolderName(s, `会话_20261217_test000${idx}`),
  }));
  for (const c of cleanedSamples) {
    if (!c.cleaned || /[<>:"/\\|?*]/.test(c.cleaned) || WINDOWS_RESERVED_NAMES.test(c.cleaned)) {
      failures.push(`Invalid sanitized folder name: ${c.cleaned}`);
    }
  }

  const ok = failures.length === 0;
  console.log(
    JSON.stringify(
      { version: SCRIPT_VERSION, ok, fixturesDir, checks, cleanedSamples, failures },
      null,
      2
    )
  );
  process.exitCode = ok ? 0 : 1;
}

function readStdin() {
  return new Promise((resolve) => {
    let data = '';
    process.stdin.setEncoding('utf8');
    process.stdin.on('data', (c) => (data += c));
    process.stdin.on('end', () => resolve(data));
    process.stdin.on('error', () => resolve(data));
  });
}

// 临时全量轨迹只由用户点名生成，遇到不同旧文件保留两者。
function materializeFull(ctx,id) {
  const map=readStateJsonStrict(ctx.mapFile,{},ctx),dir=map[id];
  if (ctx.agentKey!=='codex' || !validSessionTarget(dir,id,ctx)) throw Error('请核实 Codex 会话归属');
  const src=path.join(dir,'context','transcript.jsonl'),temp=path.join(dir,'temp');
  if (!fs.lstatSync(src,{throwIfNoEntry:false})?.isFile() || !fs.statSync(src).size || !regularDir(temp))
    throw Error('缺少可用的原始记录或临时目录');
  const digest=fileDigest(src);
  let dest=path.join(temp,'transcript_full.jsonl');
  if (fs.lstatSync(dest,{throwIfNoEntry:false})) {
    if (!fs.lstatSync(dest).isFile()) throw Error('临时记录类型异常');
    if (fileDigest(dest)!==digest) dest=path.join(temp,'transcript_full_'+digest.slice(0,16)+'.jsonl');
  }
  if (!fs.lstatSync(dest,{throwIfNoEntry:false})) fs.copyFileSync(src,dest,fs.constants.COPYFILE_EXCL);
  if (!fs.lstatSync(dest).isFile() || fileDigest(dest)!==digest) throw Error('副本校验失败，保留原文件');
  return {file:dest};
}

async function main() {
  const args = process.argv.slice(2);
  const ctx = buildRuntimeContext(parseCliAgentKey(args));
  const isHook = args.includes('--hook') || !args.some(a=>a.startsWith('--') && !a.startsWith('--agent'));
  if (!ctx.enabled && isHook) {
    process.stdout.write('{}\n');
    return;
  }

  if (ctx.invalidConfig) throw Error('会话配置异常，保留原数据');
  if (args.includes('--full-transcript')) {
    if (args.length!==4 || args[0]!=='--agent' || args[1]!=='codex' || args[2]!=='--full-transcript')
      throw Error('用法 --agent codex --full-transcript 会话ID');
    console.log(JSON.stringify(withFileLock(ctx.lockFile,()=>materializeFull(ctx,args[3]),ctx)));
    return;
  }
  if (args.includes('--upgrade-legacy') || args.includes('--migrate-legacy') || args.includes('--bin') || args.includes('--restore-session') || args.includes('--apply')) {
    if (args[0] !== '--agent' || !args[1] || normalizeAgentKeyAlias(args[1]) !== ctx.agentKey)
      throw Error('回收站命令必须以 --agent <客户端> 开头');
    let result;
    if (args[2] === '--bin' && args.length === 3) result = sessionBin(ctx);
    else if(args[2]==='--upgrade-legacy' && args.length===3)result=withFileLock(ctx.lockFile,()=>upgradeLegacy(ctx),ctx);
    else if(args[2]==='--migrate-legacy' && (args.length===4 || args.length===5 && args[4]==='--apply')){
      result=args.length===5?withFileLock(ctx.lockFile,()=>migrateLegacy(args[3],ctx,true),ctx):migrateLegacy(args[3],ctx,false);
    }
    else if (args[2] === '--restore-session' && (args.length === 4 || (args.length === 5 && args[4] === '--apply'))) {
      result = args.length === 5 ? withFileLock(ctx.lockFile,()=>restoreSession(args[3],ctx,true),ctx)
        : restoreSession(args[3],ctx,false);
    } else throw Error('回收站参数错误');
    console.log(JSON.stringify(result,null,2));
    return;
  }
  if (args.includes('--version')) {
    console.log(SCRIPT_VERSION);
    return;
  }
  if (args.includes('--report')) {
    generateStorageReport(ctx);
    return;
  }
  if (args.includes('--self-test')) {
    const idx = args.indexOf('--fixtures');
    const customDir = idx !== -1 && args[idx + 1] ? args[idx + 1] : '';
    runSelfTest(customDir);
    return;
  }
  if (args.includes('--refresh-index') && args[args.indexOf('--refresh-index') + 1]) {
    const pDir = path.resolve(args[args.indexOf('--refresh-index') + 1]);
    const idxData = withFileLock(ctx.lockFile, () => refreshSharedProjectIndex(pDir, path.basename(pDir)), ctx);
    console.log(JSON.stringify(idxData, null, 2));
    return;
  }
  if (args.includes('--prune-deleted')) {
    const pruneHook = args.includes('--hook');
    try {
      const {res,projSyncRes}=withCodexSnapshot(ctx,local=>({
        res:pruneClientDeletedSessions('',local),projSyncRes:runLinkedProjectSync(local, { silentLockTimeout: pruneHook })
      }));
      if (pruneHook) {
        process.stdout.write('{}\n');
      } else {
        console.log(
          JSON.stringify({ version: SCRIPT_VERSION, ...res, projectSync: projSyncRes }, null, 2)
        );
      }
    } catch (err) {
      if (!(pruneHook && err?.code === 'LOCK_TIMEOUT')) logError(err, 'PRUNE_DELETED', ctx);
      if (pruneHook) process.stdout.write('{}\n');
      else throw err;
    }
    return;
  }
  if (args.includes('--sync-id')) {
    const idArg = args[args.indexOf('--sync-id') + 1];
    console.log(JSON.stringify(syncSingleSessionById(idArg, ctx), null, 2));
    return;
  }
  if (args.includes('--all')) {
    syncAllHistory(ctx);
    return;
  }
  try {
    const raw = await readStdin();
    if (raw && raw.trim()) {
      const session = syncOneSession(JSON.parse(raw), { silentLockTimeout: isHook }, ctx);
      if (session?.skipped && session.reason.startsWith('transcript-'))
        logError(new Error('保留旧记录 '+session.reason),'TRANSCRIPT',ctx);
      if (ctx.backgroundMaintenance && !session?.skipped) events.schedule(ctx,session);
    }
  } catch (err) {
    // Stop 主归档对应单条具体会话，若仍抢锁超时必须留痕以便核查补同步（仅 SessionStart 巡检与连带项目同步静默退让）。
    logError(err, 'HOOK_MAIN', ctx);
  }
  process.stdout.write('{}\n');
}

if (require.main === module) {
  main();
}

module.exports = {
  SCRIPT_VERSION,
  CONFIG,
  buildRuntimeContext,
  isSymlinkOrJunction,
  isSharedProjectDirName,
  resolveProjectOrBucket,
  refreshSharedProjectIndex,
  doesMetadataBelongToAgent,
  validSessionTarget,
  readStateJsonStrict,
  writeJsonAtomic,
  withFileLock,
  cleanPromptForSessionName,
  sanitizeFolderName,
  parseTranscript,
  syncOneSession,
  syncAllHistory,
  reconcileDuplicateSessionDirs,
  extractSessionIdFromJsonl,
  extractSessionMetaFromJsonl,
  pruneClientDeletedSessions,
  purgeExpiredDeletedArchives,
  generateStorageReport,
};
