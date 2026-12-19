#!/usr/bin/env node
'use strict';

/**
 * 跨 Agent 顶层共享项目双向自动注册 + 整项目级“一处删、全局归档 7 天后清理”引擎（v3.5）
 *
 * 核心能力：
 *   1. 指定名单控制：严格读取 awo-config.json 的 enabledAgents（默认：antigravity, codex, claude, deepseekharness；workbuddy 不在名单则完全不碰）
 *   2. 双向自动识别：<HUB_ROOT>\Project\<项目名> 下的所有共享项目自动注册进所有已安装的指定 Agent 左侧项目列表，打开任一客户端直接可见可编辑
 *   3. 选项 A（一端删项目 -> 全局归档 7 天后删除）：
 *      - 通过 _tools\project-registry.json 记录每个共享项目在各指定 Agent 中的上次已注册状态
 *      - 若某共享项目此前已在 Agent X 完成注册，而本次检测到用户已在 Agent X 中将该“项目”删除：
 *        ① 同端间隔至少 60 秒再次确认后将 <HUB_ROOT>\Project\<项目名> 整目录移入 <HUB_ROOT>\Project\_archive\deleted-projects\<时间戳>_<项目名>（写入 .deleted-project-meta.json）
 *        ② 同步从其余所有指定 Agent 的项目侧栏中移除该项目条目，保持多端视图 100% 一致
 *      - _archive\deleted-projects\ 中超过 7 天（deletedRetentionDays）的项目自动彻底物理删除释放磁盘空间
 *   4. 进程锁安全：Codex 主界面或 DeepSeek Harness 正在运行时，若需改写其底层库但遇到 BUSY/进程占用，自动记入待同步队列并在客户端空闲/下次 Hook 时补齐，绝不损坏数据库。
 *
 * 用法：
 *   node sync-projects.cjs                      # 执行一次全量项目双向同步 + 删项目检测 + 7天过期清理
 *   node sync-projects.cjs --hook               # Hook 静默模式（异常写日志，stdout 固定输出 {}）
 *   node sync-projects.cjs --status             # 只读查看当前各指定 Agent 的项目挂载状态
 */

const fs = require('fs');
const path = require('path');
const os = require('os');
const { ensureDir, isSymlinkOrJunction, sleepSync, writeJsonAtomic, normalizeWinPath, withFileLock: lock } = require('../core/common.cjs');

const events=require('../core/events.cjs');
const SCRIPT_VERSION = '3.5.0';


function readStateJsonStrict(filePath, fallback = {}) {
  const bakPath = `${filePath}.bak`;
  const parseObj = (p) => {
    const txt = fs.readFileSync(p, 'utf8').replace(/^\uFEFF/, '').trim();
    if (!txt) return { empty: true, val: null };
    const v = JSON.parse(txt);
    if (!v || typeof v !== 'object' || Array.isArray(v)) throw new Error('Root must be object');
    return { empty: false, val: v };
  };
  if (!fs.existsSync(filePath)) {
    if (fs.existsSync(bakPath)) {
      try {
        const b = parseObj(bakPath);
        if (!b.empty) {
          writeJsonAtomic(filePath, b.val);
          return b.val;
        }
      } catch (_) {}
    }
    return JSON.parse(JSON.stringify(fallback));
  }
  try {
    const r = parseObj(filePath);
    if (!r.empty) return r.val;
    return JSON.parse(JSON.stringify(fallback));
  } catch (err) {
    if (fs.existsSync(bakPath)) {
      const b = parseObj(bakPath);
      if (!b.empty) {
        writeJsonAtomic(filePath, b.val, { skipBackup: true });
        return b.val;
      }
    }
    throw new Error(`Corrupted state file "${filePath}": ${err.message}`);
  }
}

function withFileLock(lockPath, fn, maxWaitMs = 1800) {
  return lock(lockPath, fn, { lockMaxWaitMs: maxWaitMs, jitter: 20 });
}
function loadProjectSyncConfig() {
  const envRoot = process.env.AWO_PROJECT_ROOT || process.env.AWO_BASE_DIR || '';
  const defaultRoot = envRoot || path.join((path.basename(__dirname) === '_tools' ? path.resolve(__dirname, '../..') : path.join(require('node:os').homedir(), 'AgentHub')), 'Project');
  const home = process.env.AWO_TEST_HOME || os.homedir();
  const candidates = [
    process.env.AWO_CONFIG_FILE || '',
    path.join(defaultRoot, '_tools', 'awo-config.json'),
    path.join(__dirname, 'awo-config.json'),
  ].filter(Boolean);

  let raw = {};
  for (const c of candidates) {
    try {
      if (fs.existsSync(c)) {
        raw = JSON.parse(fs.readFileSync(c, 'utf8').replace(/^\uFEFF/, ''));
        break;
      }
    } catch (_) {}
  }

  const projectRoot = envRoot || raw.projectRoot || path.join((path.basename(__dirname) === '_tools' ? path.resolve(__dirname, '../..') : path.join(require('node:os').homedir(), 'AgentHub')), 'Project');
  const enabledAgents = Array.isArray(raw.enabledAgents)
    ? raw.enabledAgents.map((s) => String(s).toLowerCase())
    : ['antigravity', 'codex', 'claude', 'deepseekharness'];
  const deletedRetentionDays = Number(
    process.env.AWO_DELETED_RETENTION_DAYS || raw.deletedRetentionDays || 7
  );
  const projectDeletePolicy = raw.projectDeletePolicy || 'any-agent-archive';
  const reservedDirs = new Set([
    '_tools',
    '_archive',
    '_storage',
    'archive',
    ...(raw.reservedDirs || []),
  ]);
  const agentBuckets = {
    antigravity: 'Antigravity',
    codex: 'Codex',
    claude: 'Claude Code',
    deepseekharness: 'DeepSeek Harness',
    cursor: 'Cursor',
    workbuddy: 'Workbuddy AI',
    ...(raw.agentBuckets || {}),
  };

  const reservedLower = new Set(Array.from(reservedDirs).map((s) => s.toLowerCase()));
  const bucketLower = new Set(Object.values(agentBuckets).map((s) => String(s).toLowerCase()));

  return {
    home,
    projectRoot,
    enabledAgents,
    deletedRetentionDays,
    projectDeletePolicy,
    confirmSeconds: Math.max(60, Number(raw.projectDeleteConfirmSeconds) || 60),
    reservedLower,
    bucketLower,
    toolsDir: path.join(projectRoot, '_tools'),
    registryFile: path.join(projectRoot, '_tools', 'project-registry.json'),
    lockFile: path.join(projectRoot, '_tools', 'project-sync.lock'),
    errorLog: path.join(projectRoot, '_tools', 'sync-error.log'),
    mergeLog: path.join(projectRoot, '_tools', 'sync-merge.log'),
    deletedProjectsDir: path.join(projectRoot, '_archive', 'deleted-projects'),
  };
}

function logInfo(cfg, msg) {
  try {
    ensureDir(cfg.toolsDir);
    fs.appendFileSync(cfg.mergeLog, `[${new Date().toISOString()}] [project-sync] ${msg}\n`, 'utf8');
  } catch (_) {}
}

function logErr(cfg, err) {
  try {
    ensureDir(cfg.toolsDir);
    fs.appendFileSync(
      cfg.errorLog,
      `[${new Date().toISOString()}] [project-sync] ${err && err.stack ? err.stack : String(err)}\n`,
      'utf8'
    );
  } catch (_) {}
}

/**
 * 扫描 <HUB_ROOT>\Project 顶层的所有共享项目目录（排除 _tools、_archive、各客户端散聊桶与联接点）
 */
function listDiskSharedProjects(cfg) {
  const out = [];
  if (!fs.existsSync(cfg.projectRoot)) return out;
  for (const e of fs.readdirSync(cfg.projectRoot, { withFileTypes: true })) {
    if (!e.isDirectory() || e.name.startsWith('.')) continue;
    const low = e.name.toLowerCase();
    if (cfg.reservedLower.has(low) || cfg.bucketLower.has(low)) continue;
    const full = path.join(cfg.projectRoot, e.name);
    if (isSymlinkOrJunction(full)) continue;
    out.push({ name: e.name, path: full });
  }
  return out.sort((a, b) => a.name.localeCompare(b.name));
}

// ===================== 四大指定 Agent 的底层项目注册表适配器 =====================

const { antigravityAdapter, toAntigravityFolderUri, fromAntigravityFolderUri } = require('../adapters/antigravity.cjs');
const { codexAdapter } = require('../adapters/codex.cjs');
const { claudeAdapter } = require('../adapters/claude.cjs');
const { deepseekHarnessAdapter } = require('../adapters/deepseekharness.cjs');

const ADAPTERS = {
  antigravity: antigravityAdapter,
  codex: codexAdapter,
  claude: claudeAdapter,
  deepseekharness: deepseekHarnessAdapter,
};

// ===================== 7 天整项目归档清理与双向同步主流程 =====================

function checkArchiveRoot(cfg) {
  for (const dir of [path.dirname(cfg.deletedProjectsDir), cfg.deletedProjectsDir]) {
    const st = fs.lstatSync(dir, {throwIfNoEntry:false});
    if (st && (!st.isDirectory() || st.isSymbolicLink())) throw Error('归档根目录异常');
  }
}

function readArchive(cfg, name) {
  checkArchiveRoot(cfg);
  if (typeof name !== 'string') throw Error('请提供完整归档目录名');
  const src = path.join(cfg.deletedProjectsDir, name);
  if (!name || /[\\/:]/.test(name) || path.dirname(src) !== cfg.deletedProjectsDir ||
      !fs.lstatSync(src).isDirectory()) throw Error('非法归档目录');
  const marker = path.join(src, '.deleted-project-meta.json');
  if (!fs.lstatSync(marker).isFile()) throw Error('缺少归档元数据');
  const meta = JSON.parse(fs.readFileSync(marker, 'utf8'));
  const n = meta.projectName;
  if (typeof n !== 'string' || !n || /[\\/:]|^\.|[. ]$/.test(n) ||
      cfg.reservedLower.has(n.toLowerCase()) || cfg.bucketLower.has(n.toLowerCase()) ||
      !name.endsWith('_' + n) || !/^\d{4}-\d\d-\d\dT\d\d-\d\d-\d\d-\d{3}Z_/.test(name))
    throw Error('归档名称异常');
  const suffix = name.slice(25, -n.length);
  if (suffix && !/^\d+_$/.test(suffix)) throw Error('归档目录与项目名称不匹配');
  const dest = path.join(cfg.projectRoot, n);
  if (meta.originalPath !== dest || meta.policy !== 'any-agent-archive') throw Error('归档来源不符');
  return {src, dest, meta};
}

function restoreProject(cfg, name, apply) {
  const {src, dest} = readArchive(cfg, name);
  if (fs.lstatSync(dest, {throwIfNoEntry:false})) throw Error('原路径已占用，拒绝覆盖');
  if (apply) {
    fs.renameSync(src, dest);
    try { fs.unlinkSync(path.join(dest, '.deleted-project-meta.json')); }
    catch (e) { fs.renameSync(dest, src); throw e; }
    events.record(cfg.toolsDir,'restore-project',null,name);
    logInfo(cfg, '项目已恢复，下轮同步注册 ' + dest);
  }
  return {src, dest, restored: apply};
}

function purgeExpiredDeletedProjects(cfg) {
  checkArchiveRoot(cfg);
  const purged = [];
  if (!fs.existsSync(cfg.deletedProjectsDir)) return purged;
  const maxAgeMs = Math.max(0.0001, cfg.deletedRetentionDays) * 24 * 60 * 60 * 1000;
  const now = Date.now();

  for (const e of fs.readdirSync(cfg.deletedProjectsDir, { withFileTypes: true })) {
    if (!e.isDirectory()) continue;
    const full = path.join(cfg.deletedProjectsDir, e.name);
    if (isSymlinkOrJunction(full)) continue;
    // 未知来源、损坏或时间矛盾的归档保留人工核查，禁止按目录修改时间清理。
    let meta;
    try { meta = readArchive(cfg, e.name).meta; } catch (_) { continue; }
    const start = Date.parse(meta.deletedDetectedAt);
    const end = Date.parse(meta.purgeAfter);
    const stamp = e.name.slice(0,24).replace(/T(\d\d)-(\d\d)-(\d\d)-/, 'T$1:$2:$3.');
    if (!(Date.parse(stamp) <= start && now - Date.parse(stamp) >= maxAgeMs)) continue;
    if (Number.isFinite(start) && end > start && now >= end && now - start >= maxAgeMs) {
      fs.rmSync(full, { recursive: true, force: true });
      events.record(cfg.toolsDir,'purge-project',null,e.name);
      purged.push(e.name);
      logInfo(cfg, `已自动清理满 ${cfg.deletedRetentionDays} 天的归档项目: "${full}"`);
    }
  }
  return purged;
}

function archiveEntireSharedProject(cfg, projName, projPath, deletedByAgent) {
  checkArchiveRoot(cfg);
  if (fs.lstatSync(path.join(projPath, '.deleted-project-meta.json'), {throwIfNoEntry:false}))
    throw Error('项目内已有归档标记，停止归档');
  ensureDir(cfg.deletedProjectsDir);
  const stamp = new Date().toISOString().replace(/[:.]/g, '-');
  let dest = path.join(cfg.deletedProjectsDir, `${stamp}_${projName}`);
  let seq = 1;
  while (fs.existsSync(dest)) {
    dest = path.join(cfg.deletedProjectsDir, `${stamp}_${seq++}_${projName}`);
  }

  try {
    fs.renameSync(projPath, dest);
  } catch (err) {
    if (err && (err.code === 'EBUSY' || err.code === 'EPERM')) {
      // 若目录当前正被某终端作为 CWD 占用无法移动，暂缓归档，不破坏现场
      logInfo(cfg, `项目 "${projName}" 当前被进程占用暂缓移入归档: ${err.message}`);
      return null;
    }
    throw err;
  }

  const nowIso = new Date().toISOString();
  const purgeAfter = new Date(
    Date.now() + cfg.deletedRetentionDays * 24 * 60 * 60 * 1000
  ).toISOString();
  try {
    writeJsonAtomic(
      path.join(dest, '.deleted-project-meta.json'),
      {
        projectName: projName,
        originalPath: projPath,
        deletedByAgent,
        policy: cfg.projectDeletePolicy,
        deletedDetectedAt: nowIso,
        retentionDays: cfg.deletedRetentionDays,
        purgeAfter,
      },
      { skipBackup: true }
    );
  } catch (err) {
    fs.renameSync(dest, projPath);
    throw err;
  }
  logInfo(
    cfg,
    `[选A 整项目删除归档] 检测到在 ${deletedByAgent} 中删除了项目 "${projName}"，已移入 "${dest}"（将于 ${purgeAfter} 后自动清理）`
  );
  events.record(cfg.toolsDir,'archive-project',deletedByAgent,projName);
  return { projectName: projName, deletedByAgent, archivedTo: dest, purgeAfter };
}

function syncSharedProjectsUnlocked(cfg, readOnlyStatus = false) {
  const registry = readOnlyStatus
    ? (fs.existsSync(cfg.registryFile) ? JSON.parse(fs.readFileSync(cfg.registryFile,'utf8').replace(/^\uFEFF/,'')) : {projects:{}})
    : readStateJsonStrict(cfg.registryFile, { projects: {} });
  if (!registry.projects || typeof registry.projects !== 'object') registry.projects = {};

  const activeAdapters = cfg.enabledAgents
    .map((k) => ADAPTERS[k])
    .filter((ad) => ad && ad.isInstalled(cfg));

  const agentSnapshots = {};
  for (const ad of activeAdapters) {
    agentSnapshots[ad.key] = ad.readProjects(cfg);
  }

  const diskProjects = listDiskSharedProjects(cfg);

  if (readOnlyStatus) {
    const perAgent = {};
    for (const [k, snap] of Object.entries(agentSnapshots)) {
      perAgent[k] = {
        reliable: snap.reliable,
        registeredSharedProjects: diskProjects
          .filter((p) => snap.projectsByPath.has(normalizeWinPath(p.path).toLowerCase()))
          .map((p) => p.name),
      };
    }
    return {
      version: SCRIPT_VERSION,
      enabledAgents: cfg.enabledAgents,
      installedEnabledAgents: activeAdapters.map((a) => a.key),
      projectDeletePolicy: cfg.projectDeletePolicy,
      deletedRetentionDays: cfg.deletedRetentionDays,
      confirmSeconds: cfg.confirmSeconds,
      pending: Object.entries(registry.projects).filter(([,v]) => Object.keys(v.pending || {}).length).map(([name,v]) => ({name, missingSince:v.pending})),
      diskSharedProjects: diskProjects.map((p) => p.name),
      perAgent,
    };
  }

  // 1. 先清理已满 7 天的 deleted-projects
  const purgedExpiredProjects = purgeExpiredDeletedArchivesWrapper(cfg);

  const archivedProjects = [];
  const registeredActions = [];
  const unregisteredFromPeers = [];

  // 2. 检测“客户端删除项目”事件（选项 A：任意一个已注册客户端中删除该项目 -> 整项目归档 7 天 + 从其余客户端移除）
  const survivingDiskProjects = [];
  for (const proj of diskProjects) {
    const normLower = normalizeWinPath(proj.path).toLowerCase();
    const regEntry = registry.projects[proj.name] || { registeredIn: {} };
    const prevRegIn = regEntry.registeredIn || {};

    // 只接受同一端对同一实体目录的连续可靠观测。空库熔断优先。
    let deletedByAgent = '';
    const st = fs.lstatSync(proj.path, { bigint: true });
    if (!st.isDirectory() || st.isSymbolicLink()) throw Error('项目目录已变化');
    const identity = [st.dev, st.ino, st.birthtimeNs].join('-');
    const previous = regEntry.pending || {};
    const pending = {};
    const now = Date.now();
    for (const ad of activeAdapters) {
      const snap = agentSnapshots[ad.key];
      if (!prevRegIn[ad.key] || !snap.reliable || snap.projectsByPath.has(normLower) ||
          cfg.projectDeletePolicy !== 'any-agent-archive') continue;
      const count = Object.values(registry.projects).filter(v => v.registeredIn?.[ad.key]).length;
      if (count >= 2 && !snap.totalRecords) continue;
      const last = previous[ad.key];
      if (last?.identity === identity && Number.isSafeInteger(last.since) && last.since <= now) {
        pending[ad.key] = last;
        if (now - last.since >= cfg.confirmSeconds * 1000) deletedByAgent = ad.key;
      } else {
        pending[ad.key] = { since: now, identity };
        logInfo(cfg, '待复核项目移除 ' + ad.key + ' / ' + proj.name);
      }
    }
    regEntry.pending = pending;
    registry.projects[proj.name] = regEntry;

    if (deletedByAgent && cfg.projectDeletePolicy === 'any-agent-archive') {
      const archRes = archiveEntireSharedProject(cfg, proj.name, proj.path, deletedByAgent);
      if (archRes) {
        archivedProjects.push(archRes);
        // 同步从其余所有指定 Agent 侧栏移除该项目
        for (const peer of activeAdapters) {
          if (peer.key === deletedByAgent) continue;
          if (peer.unregisterProject(cfg, proj.path)) {
            unregisteredFromPeers.push({ project: proj.name, agent: peer.key });
          }
        }
        delete registry.projects[proj.name];
        continue;
      }
    }

    survivingDiskProjects.push(proj);
  }

  // 同时清理用户直接在资源管理器里手动删掉的共享项目在其他客户端的残留条目
  const survivingNames = new Set(survivingDiskProjects.map((p) => p.name));
  for (const [trackedName, trackedInfo] of Object.entries(registry.projects)) {
    if (!survivingNames.has(trackedName)) {
      const oldPath = trackedInfo.path || path.join(cfg.projectRoot, trackedName);
      if (!fs.existsSync(oldPath)) {
        for (const ad of activeAdapters) {
          if (ad.unregisterProject(cfg, oldPath)) {
            unregisteredFromPeers.push({ project: trackedName, agent: ad.key });
          }
        }
        delete registry.projects[trackedName];
      }
    }
  }

  // 3. 将所有存活的顶层共享项目双向注册到每一个已安装的指定 Agent 中！
  for (const proj of survivingDiskProjects) {
    const normLower = normalizeWinPath(proj.path).toLowerCase();
    const regEntry = registry.projects[proj.name] || {
      path: proj.path,
      registeredIn: {},
    };
    regEntry.path = proj.path;
    regEntry.registeredIn = regEntry.registeredIn || {};

    for (const ad of activeAdapters) {
      const snap = agentSnapshots[ad.key];
      if (snap.projectsByPath.has(normLower)) {
        const existing = snap.projectsByPath.get(normLower);
        regEntry.registeredIn[ad.key] = existing.id || true;
      } else {
        if (regEntry.pending?.[ad.key] || (!snap.reliable && regEntry.registeredIn[ad.key])) continue;
        const newId = ad.registerProject(cfg, proj.name, proj.path);
        if (newId) {
          regEntry.registeredIn[ad.key] = newId;
          registeredActions.push({ project: proj.name, agent: ad.key, id: newId });
          logInfo(cfg, `已将共享项目 "${proj.name}" 自动注册至 ${ad.key} (${newId})`);
        }
      }
    }

    regEntry.updatedAt = new Date().toISOString();
    registry.projects[proj.name] = regEntry;
  }

  writeJsonAtomic(cfg.registryFile, registry);

  return {
    version: SCRIPT_VERSION,
    enabledAgents: cfg.enabledAgents,
    installedEnabledAgents: activeAdapters.map((a) => a.key),
    syncedSharedProjectsCount: survivingDiskProjects.length,
    registeredActions,
    archivedProjects,
    unregisteredFromPeers,
    purgedExpiredProjects,
  };
}

function purgeExpiredDeletedArchivesWrapper(cfg) {
  return purgeExpiredDeletedProjects(cfg);
}

function syncSharedProjects(options = {}) {
  const cfg = loadProjectSyncConfig();
  if (options.statusOnly) return syncSharedProjectsUnlocked(cfg,true);
  return withFileLock(cfg.lockFile, () =>
    syncSharedProjectsUnlocked(cfg, Boolean(options.statusOnly))
  );
}

function main() {
  const args = process.argv.slice(2);
  if (args.includes('--version')) {
    console.log(SCRIPT_VERSION);
    return;
  }
  const hookMode = args.includes('--hook');
  const statusOnly = args.includes('--status');
  const cfg = loadProjectSyncConfig();

  try {
    if (args.includes('--restore-project')) {
      if (args[0] !== '--restore-project' || !(args.length === 2 || (args.length === 3 && args[2] === '--apply'))) throw Error('恢复参数错误');
      const name = args[args.indexOf('--restore-project') + 1];
      const result = withFileLock(cfg.lockFile, () => restoreProject(cfg, name, args.includes('--apply')));
      console.log(JSON.stringify(result, null, 2));
      return;
    }
    if (args.some(a => !['--status','--hook'].includes(a))) throw Error('未知参数，未执行项目同步');
    const res = syncSharedProjects({ statusOnly });
    if (hookMode) {
      process.stdout.write('{}\n');
    } else {
      console.log(JSON.stringify(res, null, 2));
    }
  } catch (err) {
    logErr(cfg, err);
    if (hookMode) {
      process.stdout.write('{}\n');
    } else {
      throw err;
    }
  }
}

if (require.main === module) {
  main();
}

module.exports = {
  SCRIPT_VERSION,
  loadProjectSyncConfig,
  syncSharedProjects,
  toAntigravityFolderUri,
  fromAntigravityFolderUri,
};
