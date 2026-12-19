#!/usr/bin/env node
'use strict';

/**
 * agent-hub v2.1 -> v3.0 无损目录迁移与 Codex 侧栏路径修复工具
 *
 * 模式：
 *   1. 只读预览（默认）：node migrate-v2-to-v3.cjs --dry-run
 *   2. 正式执行：        node migrate-v2-to-v3.cjs --apply [--include-workbuddy]
 *
 *   3. 只读联接体检：  node migrate-v2-to-v3.cjs --doctor（有异常返回 2）
 *
 * 安全保证：
 *   - 绝不删除任何用户数据（同名冲突保留较新文件，旧版归档至 _archive\migration-conflicts\）
 *   - 执行前核对总文件数、完整备份各端 session-map.json 与 Codex SQLite / JSON 状态文件，并自动生成 rollback.ps1
 *   - 检测 Codex Desktop 与 WorkBuddy-app 进程状态：若 WorkBuddy 正在运行，默认自动跳过 WorkBuddy 目录防止锁冲突
 *   - 每个业务项目上移后保留历史入口，已迁移项目可独立运行 --repair-link <agent> <项目名> [--apply]
 */

const fs = require('fs');
const path = require('path');
const os = require('os');
const { execSync } = require('child_process');

const PROJECT_ROOT = process.env.AWO_PROJECT_ROOT || path.join((path.basename(__dirname) === '_tools' ? path.resolve(__dirname, '../..') : path.join(require('node:os').homedir(), 'AgentHub')), 'Project');
const CODEX_HOME = process.env.CODEX_HOME || path.join(os.homedir(), '.codex');
const TPL_DIR = path.basename(__dirname)==='_tools' ? path.join(process.env.AI_AGENT_PLUGIN_ROOT || path.join((path.basename(__dirname) === '_tools' ? path.resolve(__dirname, '../..') : path.join(require('node:os').homedir(), 'AgentHub')), 'Plugin'),'skill','agent-hub','templates') : __dirname;

const AGENT_BUCKETS = {
  antigravity: 'Antigravity',
  codex: 'Codex',
  workbuddy: 'Workbuddy AI',
};

const INTERNAL_SUBDIRS = new Set(['_tools', '_archive', '_storage', 'archive', 'Project', 'NewProject']);

function ensureDir(d) {
  if (!fs.existsSync(d)) fs.mkdirSync(d, { recursive: true });
}

function isJunction(p) {
  try {
    return fs.lstatSync(p).isSymbolicLink();
  } catch (_) {
    return false;
  }
}

function countRealFilesRecursive(rootDir) {
  let count = 0;
  if (!fs.existsSync(rootDir)) return 0;
  const stack = [rootDir];
  while (stack.length > 0) {
    const cur = stack.pop();
    for (const e of fs.readdirSync(cur, { withFileTypes: true })) {
      const full = path.join(cur, e.name);
      if (isJunction(full)) continue;
      if (e.isDirectory()) stack.push(full);
      else if (e.isFile()) count++;
    }
  }
  return count;
}

function detectRunningApps() {
  let codexUiRunning = false;
  let workbuddyRunning = false;
  const rawNames = [];
  try {
    const out = execSync(
      'powershell -NoProfile -Command "Get-Process | Where-Object { $_.ProcessName -match \'codex|workbuddy\' } | Select-Object -ExpandProperty ProcessName"',
      { encoding: 'utf8' }
    );
    for (const line of out.split(/\r?\n/).map((s) => s.trim()).filter(Boolean)) {
      rawNames.push(line);
      const lower = line.toLowerCase();
      if (lower.includes('workbuddy')) workbuddyRunning = true;
      // codex-windows-sandbox-service 是后台空闲沙盒服务，不锁定 ~/.codex SQLite；Codex / CodexDesktop / Electron 主程序才锁定
      if (lower.includes('codex') && !lower.includes('sandbox-service')) {
        codexUiRunning = true;
      }
    }
  } catch (_) {}
  return { codexUiRunning, workbuddyRunning, rawNames: Array.from(new Set(rawNames)) };
}

function buildMigrationPlan(options = {}) {
  const procs = detectRunningApps();
  const includeWorkbuddy = Boolean(options.includeWorkbuddy && !procs.workbuddyRunning);

  const actions = {
    promoteProjects: [], // { agentKey, from, to, mergeIntoExisting, createTransitionJunction }
    promoteScatterSessions: [], // { agentKey, from, to }
    moveArchivesAndTools: [], // { kind, from, to }
    codexPathRewrites: [], // { oldPrefix, newPrefix }
    skippedReasons: [],
  };

  if (procs.codexUiRunning) {
    actions.skippedReasons.push(
      '检测到 Codex 主程序正在运行（可能锁定 state_5.sqlite），请先关闭 Codex 再执行 --apply'
    );
  }
  if (procs.workbuddyRunning) {
    actions.skippedReasons.push(
      `检测到 WorkBuddy-app 正在后台运行，为防止锁定 .workbuddy-ai 目录，本次跳过 Workbuddy AI 目录迁移（关闭 WorkBuddy 后加 --include-workbuddy 即可一键补迁合并）`
    );
  } else if (!options.includeWorkbuddy) {
    actions.skippedReasons.push(
      '未传 --include-workbuddy，默认仅迁移 Antigravity 与 Codex（如需一并迁移 Workbuddy AI 请加 --include-workbuddy）'
    );
  }

  const plannedTopProjects = new Set();

  const scanAgentBucket = (agentKey, bucketName, scatterSubfolderNames) => {
    const bucketPath = path.join(PROJECT_ROOT, bucketName);
    if (!fs.existsSync(bucketPath)) return;

    for (const entry of fs.readdirSync(bucketPath, { withFileTypes: true })) {
      if (!entry.isDirectory()) continue;
      const fullSrc = path.join(bucketPath, entry.name);
      if (isJunction(fullSrc)) continue;

      // 1. 无项目散聊子桶（如 Antigravity\Project、Codex\NewProject）-> 里面的会话上移一层到客户端散聊桶根下
      if (scatterSubfolderNames.includes(entry.name)) {
        for (const sEntry of fs.readdirSync(fullSrc, { withFileTypes: true })) {
          const sFrom = path.join(fullSrc, sEntry.name);
          const sTo = path.join(bucketPath, sEntry.name);
          actions.promoteScatterSessions.push({
            agentKey,
            itemName: sEntry.name,
            from: sFrom,
            to: sTo,
          });
        }
        actions.moveArchivesAndTools.push({
          kind: 'remove-empty-scatter-wrapper',
          from: fullSrc,
          to: '(子项上移后移除空壳目录)',
        });
        continue;
      }

      // 2. 旧归档目录归拢到顶层 _archive
      if (entry.name === '_archive') {
        const delSrc = path.join(fullSrc, 'deleted');
        if (fs.existsSync(delSrc)) {
          actions.moveArchivesAndTools.push({
            kind: 'merge-deleted-archive',
            agentKey,
            from: delSrc,
            to: path.join(PROJECT_ROOT, '_archive', 'deleted', agentKey),
          });
        }
        actions.moveArchivesAndTools.push({
          kind: 'archive-legacy-dir',
          agentKey,
          from: fullSrc,
          to: path.join(PROJECT_ROOT, '_archive', `legacy_${agentKey}_archive`),
        });
        continue;
      }

      if (entry.name === 'archive') {
        actions.moveArchivesAndTools.push({
          kind: 'archive-codex-legacy',
          agentKey,
          from: fullSrc,
          to: path.join(PROJECT_ROOT, '_archive', `legacy_${agentKey}_archive_folder`),
        });
        continue;
      }

      // 3. 旧 _tools 目录保留备份后归档
      if (entry.name === '_tools') {
        actions.moveArchivesAndTools.push({
          kind: 'migrate-session-map-and-archive-tools',
          agentKey,
          from: fullSrc,
          mapTo: path.join(PROJECT_ROOT, '_tools', 'session-map', `${agentKey}.json`),
          archiveOldToolsTo: path.join(PROJECT_ROOT, '_tools', '_backup', `v2_${agentKey}_tools`),
        });
        continue;
      }

      // 4. 其余业务项目目录：先判断它是不是一个“已经在散聊桶根下的散聊会话”（即含 context/元数据.json）
      if (fs.existsSync(path.join(fullSrc, 'context', '元数据.json'))) {
        continue; // 已经是 v3 形态的散聊会话，原地不动
      }

      // 5. 业务项目 -> 上移到顶层 <HUB_ROOT>\Project\<项目名> 成为多 AI 共享项目！
      if (entry.name.startsWith('.') || entry.name.startsWith('_')) continue;
      const destProj = projectPair(agentKey,entry.name).to;
      const willMerge = fs.existsSync(destProj) || plannedTopProjects.has(entry.name.toLowerCase());
      plannedTopProjects.add(entry.name.toLowerCase());
      actions.promoteProjects.push({
        agentKey,
        projectName: entry.name,
        from: fullSrc,
        to: destProj,
        mergeIntoExisting: willMerge,
        createTransitionJunction: true,
      });

      if (agentKey === 'codex') {
        actions.codexPathRewrites.push({
          oldPrefix: fullSrc,
          newPrefix: destProj,
        });
      }
    }

    if (agentKey === 'codex') {
      actions.codexPathRewrites.push({
        oldPrefix: path.join(bucketPath, 'NewProject'),
        newPrefix: bucketPath,
      });
      actions.codexPathRewrites.push({
        oldPrefix: path.join(bucketPath, 'Project'),
        newPrefix: bucketPath,
      });
    }
  };

  // 所有业务项目迁移时保留旧路径。
  scanAgentBucket('antigravity', AGENT_BUCKETS.antigravity, ['Project']);
  scanAgentBucket('codex', AGENT_BUCKETS.codex, ['NewProject', 'Project']);
  if (includeWorkbuddy) {
    scanAgentBucket('workbuddy', AGENT_BUCKETS.workbuddy, ['NewProject']);
  }

  return { procs, includeWorkbuddy, actions, internalLinks:mapLinks(actions) };
}

function moveOrMergeDirectorySafe(srcDir, destDir, conflictArchiveRoot) {
  if (!fs.existsSync(srcDir)) return { lockedInPlace: false };
  if (!fs.existsSync(destDir)) {
    ensureDir(path.dirname(destDir));
    try {
      fs.renameSync(srcDir, destDir);
      return { lockedInPlace: false };
    } catch (err) {
      if (err && (err.code === 'EBUSY' || err.code === 'EPERM')) {
        // 当前宿主窗口正把 srcDir 作为 CWD 打开锁定顶层目录句柄：把内部所有子项移动到 destDir，保留空壳避免报错
        ensureDir(destDir);
      } else {
        throw err;
      }
    }
  }
  // 目标已存在或源顶层目录被当前窗口占用：逐项合并子目录/文件
  let anyChildLocked = false;
  for (const entry of fs.readdirSync(srcDir, { withFileTypes: true })) {
    const sItem = path.join(srcDir, entry.name);
    const dItem = path.join(destDir, entry.name);
    try {
      if (entry.isSymbolicLink()) {
        if (present(dItem)) { anyChildLocked = true; continue; }
        fs.renameSync(sItem,dItem);
      } else if (isJunction(dItem)) {
        anyChildLocked = true;
      } else if (entry.isDirectory()) {
        const subRes = moveOrMergeDirectorySafe(
          sItem,
          dItem,
          path.join(conflictArchiveRoot, entry.name)
        );
        if (subRes && subRes.lockedInPlace) anyChildLocked = true;
      } else if (entry.isFile()) {
        if (!fs.existsSync(dItem)) {
          fs.renameSync(sItem, dItem);
        } else {
          const sStat = fs.statSync(sItem);
          const dStat = fs.statSync(dItem);
          ensureDir(conflictArchiveRoot);
          if (sStat.mtimeMs > dStat.mtimeMs + 500) {
            fs.renameSync(dItem, path.join(conflictArchiveRoot, `replaced_${entry.name}`));
            fs.renameSync(sItem, dItem);
          } else {
            fs.renameSync(sItem, path.join(conflictArchiveRoot, `older_${entry.name}`));
          }
        }
      }
    } catch (childErr) {
      if (childErr && (childErr.code === 'EBUSY' || childErr.code === 'EPERM')) {
        if (!entry.isSymbolicLink()) fs.cpSync(sItem, dItem, { recursive: true, verbatimSymlinks:true });
        anyChildLocked = true;
      } else {
        throw childErr;
      }
    }
  }
  if (!anyChildLocked && fs.readdirSync(srcDir).length === 0) {
    try {
      fs.rmdirSync(srcDir);
      return { lockedInPlace: false };
    } catch (_) {
      return { lockedInPlace: true };
    }
  }
  return { lockedInPlace: true };
}

function rewriteMappedSessionPath(oldPath, agentKey) {
  if (!oldPath || typeof oldPath !== 'string') return oldPath;
  const bucketName = AGENT_BUCKETS[agentKey];
  const bucketPrefix = path.join(PROJECT_ROOT, bucketName) + path.sep;
  if (!oldPath.toLowerCase().startsWith(bucketPrefix.toLowerCase())) return oldPath;

  const rest = oldPath.slice(bucketPrefix.length);
  const parts = rest.split(/[\\/]+/).filter(Boolean);
  if (parts.length < 2) return oldPath;

  const first = parts[0];
  if (first === 'Project' || first === 'NewProject') {
    // 原散聊子桶 -> 直接落入客户端散聊桶根下
    return path.join(PROJECT_ROOT, bucketName, ...parts.slice(1));
  }
  // 原业务项目 -> 上移到顶层 <HUB_ROOT>\Project\<项目名>\<会话名>
  return path.join(PROJECT_ROOT, ...parts);
}

function rewriteCodexPathString(str, rewrites) {
  if (typeof str !== 'string' || !str) return str;
  const hasExtendedPrefix = str.startsWith('\\\\?\\');
  const bare = hasExtendedPrefix ? str.slice(4) : str;

  for (const rule of rewrites) {
    const oldLow = rule.oldPrefix.toLowerCase();
    const bareLow = bare.toLowerCase();
    if (bareLow === oldLow || bareLow.startsWith(oldLow + '\\') || bareLow.startsWith(oldLow + '/')) {
      const suffix = bare.slice(rule.oldPrefix.length);
      const updated = rule.newPrefix + suffix;
      return hasExtendedPrefix ? `\\\\?\\${updated}` : updated;
    }
  }
  return str;
}

function patchCodexDatabasesAndState(rewrites, backupDir) {
  if (!rewrites || rewrites.length === 0) return { skipped: true };
  const { DatabaseSync } = require('node:sqlite');
  ensureDir(backupDir);

  const summary = {
    state5ProjectRootsUpdated: 0,
    state5ThreadsUpdated: 0,
    globalStateJsonUpdated: false,
    globalStateSqliteRowsUpdated: 0,
  };

  // 1. 完整备份 Codex 状态库与 JSON
  for (const f of [
    'state_5.sqlite',
    'state_5.sqlite-wal',
    'state_5.sqlite-shm',
    '.codex-global-state.sqlite',
    '.codex-global-state.sqlite-wal',
    '.codex-global-state.sqlite-shm',
    '.codex-global-state.json',
  ]) {
    const p = path.join(CODEX_HOME, f);
    if (fs.existsSync(p)) fs.copyFileSync(p, path.join(backupDir, f));
  }

  // 2. 更新 state_5.sqlite (project_roots.path + threads.cwd)
  const state5Path = path.join(CODEX_HOME, 'state_5.sqlite');
  if (fs.existsSync(state5Path)) {
    const db = new DatabaseSync(state5Path);
    try {
      const roots = db.prepare('SELECT project_id, position, path FROM project_roots').all();
      const updRoot = db.prepare(
        'UPDATE project_roots SET path = ? WHERE project_id = ? AND position = ?'
      );
      for (const r of roots) {
        const nextP = rewriteCodexPathString(r.path, rewrites);
        if (nextP !== r.path) {
          updRoot.run(nextP, r.project_id, r.position);
          summary.state5ProjectRootsUpdated++;
        }
      }

      const threads = db.prepare('SELECT id, cwd FROM threads').all();
      const updThread = db.prepare('UPDATE threads SET cwd = ? WHERE id = ?');
      for (const t of threads) {
        const nextCwd = rewriteCodexPathString(t.cwd, rewrites);
        if (nextCwd !== t.cwd) {
          updThread.run(nextCwd, t.id);
          summary.state5ThreadsUpdated++;
        }
      }
    } finally {
      db.close();
    }
  }

  // 3. 更新 .codex-global-state.json 中的 local-projects[].rootPaths
  const gsJsonPath = path.join(CODEX_HOME, '.codex-global-state.json');
  if (fs.existsSync(gsJsonPath)) {
    const gs = JSON.parse(fs.readFileSync(gsJsonPath, 'utf8'));
    if (gs['local-projects'] && typeof gs['local-projects'] === 'object') {
      for (const proj of Object.values(gs['local-projects'])) {
        if (proj && Array.isArray(proj.rootPaths)) {
          proj.rootPaths = proj.rootPaths.map((rp) => {
            const np = rewriteCodexPathString(rp, rewrites);
            if (np !== rp) summary.globalStateJsonUpdated = true;
            return np;
          });
        }
      }
    }
    if (summary.globalStateJsonUpdated) {
      fs.writeFileSync(gsJsonPath, JSON.stringify(gs), 'utf8');
    }
  }

  // 4. 更新 .codex-global-state.sqlite 中的 local-projects 与 writableRoots
  const gsDbPath = path.join(CODEX_HOME, '.codex-global-state.sqlite');
  if (fs.existsSync(gsDbPath)) {
    const db = new DatabaseSync(gsDbPath);
    try {
      const rows = db
        .prepare("SELECT scope, key, value FROM settings WHERE value LIKE '%Project%Codex%'")
        .all();
      const upd = db.prepare('UPDATE settings SET value = ? WHERE scope = ? AND key = ?');
      for (const r of rows) {
        let nextVal = r.value;
        for (const rule of rewrites) {
          const escOld = JSON.stringify(rule.oldPrefix).slice(1, -1);
          const escNew = JSON.stringify(rule.newPrefix).slice(1, -1);
          nextVal = nextVal.split(escOld).join(escNew);
        }
        if (nextVal !== r.value) {
          upd.run(nextVal, r.scope, r.key);
          summary.globalStateSqliteRowsUpdated++;
        }
      }
    } finally {
      db.close();
    }
  }

  return summary;
}

function applyMigration(plan, stamp) {
  if (plan.procs.codexUiRunning) {
    throw new Error('Codex 主程序正在运行，已中止迁移以确保数据库安全。');
  }

  const unifiedTools = path.join(PROJECT_ROOT, '_tools');
  const backupBase = path.join(unifiedTools, '_backup', `v3_migration_${stamp}`);
  const conflictDir = path.join(PROJECT_ROOT, '_archive', `migration_conflicts_${stamp}`);
  ensureDir(unifiedTools);
  ensureDir(path.join(unifiedTools, 'session-map'));
  ensureDir(backupBase);

  const audit = plan.internalLinks;
  fs.writeFileSync(path.join(backupBase,'links-before.json'),JSON.stringify(audit,null,2),'utf8');
  if (audit.errors.length) throw Error('目录扫描不完整，请检查 links-before.json');
  if (audit.links.some(r=>r.action==='conflict')) {
    throw Error('发现联接路径冲突，未移动项目。请检查 '+path.join(backupBase,'links-before.json'));
  }
  const undoLinks = [];
  const filesBefore = countRealFilesRecursive(PROJECT_ROOT);
  const rollbackLines = [
    '# v3.0 迁移一键回滚脚本（PowerShell）',
    `$ErrorActionPreference = 'Stop'`,
  ];

  // 0. 先完整备份现有各端 session-map.json
  for (const agentKey of ['antigravity', 'codex']) {
    const oldMap = path.join(PROJECT_ROOT, AGENT_BUCKETS[agentKey], '_tools', 'session-map.json');
    if (fs.existsSync(oldMap)) {
      fs.copyFileSync(oldMap, path.join(backupBase, `${agentKey}_session-map.v2.json`));
    }
  }

  // 1. 上移业务项目到顶层共享项目（需要过渡 Junction 的自动建 mklink /J）
  const promotedDirs = [];
  const activeLockedShells = [];
  const linkResults = [];
  const quote = value => "'" + value.replaceAll("'", "''") + "'";
  for (const item of plan.actions.promoteProjects) {
    const moveRes = moveOrMergeDirectorySafe(
      item.from,
      item.to,
      path.join(conflictDir, item.projectName)
    );
    promotedDirs.push(item.to);
    let status;
    try { status = ensureProjectLink(item.agentKey, item.projectName, true); }
    catch (err) { status = 'error: ' + err.message; }
    linkResults.push({from:item.from,to:item.to,status});
    if (moveRes.lockedInPlace || status === 'conflict') activeLockedShells.push(item.from);
    if (status === 'created') {
      rollbackLines.push(
        `$entry = Get-Item -LiteralPath ${quote(item.from)} -Force`,
        `if ($entry.LinkType -ne 'Junction' -or $entry.Target -ne ${quote(item.to)}) { throw '旧入口已改变，停止回滚' }`,
        `[IO.Directory]::Delete(${quote(item.from)}, $false)`
      );
    }
    if (!item.mergeIntoExisting && status === 'created') {
      rollbackLines.push(`Move-Item -LiteralPath ${quote(item.to)} -Destination ${quote(item.from)}`);
    }
  }

  // 2. 将无项目散聊子桶（Antigravity\Project、Codex\NewProject）中的会话上移到客户端散聊桶根下
  for (const item of plan.actions.promoteScatterSessions) {
    moveOrMergeDirectorySafe(item.from, item.to, path.join(conflictDir, 'scatter', item.itemName));
  }

  // 3. 归拢 _archive 与迁移重写 session-map/<agentKey>.json，并归档旧 _tools
  for (const op of plan.actions.moveArchivesAndTools) {
    if (op.kind === 'remove-empty-scatter-wrapper') {
      if (fs.existsSync(op.from) && fs.readdirSync(op.from).length === 0) {
        fs.rmdirSync(op.from);
      }
    } else if (op.kind === 'merge-deleted-archive') {
      if (fs.existsSync(op.from)) {
        moveOrMergeDirectorySafe(op.from, op.to, path.join(conflictDir, 'deleted', op.agentKey));
      }
    } else if (op.kind === 'archive-legacy-dir' || op.kind === 'archive-codex-legacy') {
      if (fs.existsSync(op.from) && fs.readdirSync(op.from).length > 0) {
        const fresh = !present(op.to);
        moveOrMergeDirectorySafe(op.from, op.to, path.join(conflictDir, 'legacy_archive'));
        if (fresh && !present(op.from)) {
          rollbackLines.push(
            "if (Test-Path -LiteralPath "+quote(op.from)+") { throw '原归档位置已占用' }",
            "if ((Get-Item -Force -LiteralPath "+quote(op.to)+").LinkType) { throw '归档已变更' }",
            "Move-Item -LiteralPath "+quote(op.to)+" -Destination "+quote(op.from)
          );
        }
      } else if (fs.existsSync(op.from)) {
        fs.rmdirSync(op.from);
      }
    } else if (op.kind === 'migrate-session-map-and-archive-tools') {
      const oldMapFile = path.join(op.from, 'session-map.json');
      if (fs.existsSync(oldMapFile)) {
        const oldMap = JSON.parse(fs.readFileSync(oldMapFile, 'utf8'));
        const newMap = {};
        for (const [cid, p] of Object.entries(oldMap)) {
          newMap[cid] = rewriteMappedSessionPath(p, op.agentKey);
        }
        const mapDest = op.mapTo;
        ensureDir(path.dirname(mapDest));
        fs.writeFileSync(mapDest, JSON.stringify(newMap, null, 2) + '\n', 'utf8');
        fs.copyFileSync(mapDest, `${mapDest}.bak`);
      }
      if (fs.existsSync(op.from)) {
        moveOrMergeDirectorySafe(op.from, op.archiveOldToolsTo, path.join(conflictDir, 'old_tools'));
      }
    }
  }

  const rollbackScriptPath = path.join(backupBase, 'rollback-v3-to-v2.ps1');
  function saveRollback() {
    const checks = undoLinks.flatMap(block=>block.slice(0,2));
    const lines = [...rollbackLines.slice(0,2),...checks,...undoLinks.flat(),...rollbackLines.slice(2)];
    fs.writeFileSync(rollbackScriptPath,'\uFEFF'+lines.join('\r\n')+'\r\n','utf8');
  }
  saveRollback();
  const linkChanges = redirectLinks(audit,undoLinks,quote);
  saveRollback();

  // 4. 部署 v3.0 统一引擎到 <HUB_ROOT>\Project\_tools\
  fs.copyFileSync(path.join(TPL_DIR, 'awo-config.json'), path.join(unifiedTools, 'awo-config.json'));
  fs.copyFileSync(
    path.join(TPL_DIR, 'sync-session-template.cjs'),
    path.join(unifiedTools, 'sync-session.cjs')
  );
  fs.copyFileSync(
    path.join(TPL_DIR, 'export-project.cjs'),
    path.join(unifiedTools, 'export-project.cjs')
  );

  // 5. 更新所有已迁移会话内 元数据.json 的 agentKey / projectName / isSharedProject，并为每个顶层共享项目初始化《项目索引.json》
  const engine = require(path.join(unifiedTools, 'sync-session.cjs'));
  for (const pEntry of fs.readdirSync(PROJECT_ROOT, { withFileTypes: true })) {
    if (!pEntry.isDirectory()) continue;
    const pFull = path.join(PROJECT_ROOT, pEntry.name);
    if (isJunction(pFull)) continue;
    if (['_tools', '_archive', '_storage', 'archive'].includes(pEntry.name)) continue;

    const isShared = engine.isSharedProjectDirName(pEntry.name);
    for (const sEntry of fs.readdirSync(pFull, { withFileTypes: true })) {
      if (!sEntry.isDirectory()) continue;
      const sFull = path.join(pFull, sEntry.name);
      if (isJunction(sFull)) continue;
      const metaFile = path.join(sFull, 'context', '元数据.json');
      if (!fs.existsSync(metaFile)) continue;
      try {
        const meta = JSON.parse(fs.readFileSync(metaFile, 'utf8'));
        meta.projectName = pEntry.name;
        meta.isSharedProject = isShared;
        if (!meta.agentKey && meta.agent) {
          const al = String(meta.agent).toLowerCase();
          if (al.includes('antigravity')) meta.agentKey = 'antigravity';
          else if (al.includes('codex')) meta.agentKey = 'codex';
          else if (al.includes('workbuddy')) meta.agentKey = 'workbuddy';
        }
        fs.writeFileSync(metaFile, JSON.stringify(meta, null, 2) + '\n', 'utf8');
      } catch (_) {}
    }

    if (isShared) {
      engine.refreshSharedProjectIndex(pFull, pEntry.name);
    }
  }

  // 6. 同步修复 Codex SQLite 与 .codex-global-state 路径
  const codexDbBackupDir = path.join(backupBase, 'codex_db_before_v3');
  const codexPatchRes = patchCodexDatabasesAndState(
    plan.actions.codexPathRewrites,
    codexDbBackupDir
  );
  if (fs.existsSync(codexDbBackupDir) && fs.readdirSync(codexDbBackupDir).length) {
    rollbackLines.push("Get-ChildItem -LiteralPath "+quote(codexDbBackupDir)+" -File | Copy-Item -Destination "+quote(CODEX_HOME)+" -Force");
  }
  saveRollback();
  const after = scanLinks();
  const byName = new Map(after.links.map(r=>[r.file.toLowerCase(),r]));
  const missing = [], mismatched = [];
  for (const row of audit.links) {
    const found = byName.get(row.nextFile.toLowerCase());
    if (!found) missing.push(row.nextFile);
    else if (row.identity && found.identity !== row.identity) mismatched.push(row.nextFile);
  }
  const linkAudit = {count:after.count,issues:after.issues,errors:after.errors,missing,mismatched,linkChanges};
  fs.writeFileSync(path.join(backupBase,'links-after.json'),JSON.stringify({...after,missing,mismatched,linkChanges},null,2),'utf8');
  if (after.issues.length || after.errors.length || missing.length || mismatched.length || linkResults.some(r=>!['existing','created'].includes(r.status)) || linkChanges.some(r=>r.status!=='updated')) process.exitCode=2;

  const filesAfter = countRealFilesRecursive(PROJECT_ROOT);

  return {
    backupBase,
    rollbackScriptPath,
    filesBefore,
    filesAfter,
    codexPatchRes,
    promotedProjectsCount: plan.actions.promoteProjects.length,
    promotedScatterCount: plan.actions.promoteScatterSessions.length,
    activeLockedShells,
    linkResults,
    linkAudit,
  };
}

function projectPair(agent,name){
  const bucket=Object.hasOwn(AGENT_BUCKETS,agent)&&AGENT_BUCKETS[agent]
  const reserved=[...INTERNAL_SUBDIRS,...Object.values(AGENT_BUCKETS),'Claude Code','DeepSeek Harness','Cursor']
  if(!bucket || !name || /[\\/:*?"<>|\x00-\x1f]|[. ]$|^[._]/.test(name) ||
      reserved.some(x=>x.toLowerCase()===name.toLowerCase())) throw Error('非法项目名或客户端')
  const parent=path.resolve(PROJECT_ROOT,bucket),to=path.resolve(PROJECT_ROOT,name)
  if(!fs.lstatSync(parent).isDirectory() || isJunction(parent) || isJunction(to)) throw Error('项目或客户端路径为联接或异常路径')
  return {from:path.join(parent,name),to}
}

function ensureProjectLink(agent,name,apply){
  const {from,to}=projectPair(agent,name)
  if(!fs.lstatSync(to).isDirectory())throw Error('目标不是项目目录')
  const old=fs.lstatSync(from,{throwIfNoEntry:false})
  if(old){
    if(old.isSymbolicLink() && path.resolve(fs.readlinkSync(from)).toLowerCase()===to.toLowerCase())return 'existing'
    return 'conflict'
  }
  if(!apply)return 'planned'
  fs.symlinkSync(to,from,'junction')
  if(fs.realpathSync.native(from)!==fs.realpathSync.native(to))throw Error('联接校验失败')
  return 'created'
}

function repairLink(args){
  const [agent,name,flag]=args
  if(args.length<2 || args.length>3 || (flag && flag!=='--apply'))throw Error('--repair-link <agent> <项目名> [--apply]')
  const pair=projectPair(agent,name)
  if(!fs.existsSync(path.join(pair.to,'项目索引.json')))throw Error('缺少项目索引，拒绝自动联接')
  const status=ensureProjectLink(agent,name,flag==='--apply')
  console.log(JSON.stringify({...pair,status}))
  if(status==='conflict')process.exitCode=2
}


// 只遍历真实目录，联接作为叶子记录。检查目标时不向下遍历其内容。
const samePath = (a,b) => path.relative(a,b) === '';
const present = p => fs.lstatSync(p,{throwIfNoEntry:false});
function scanLinks() {
  const links = [], errors = [], stack = [path.resolve(PROJECT_ROOT)];
  const buckets = [PROJECT_ROOT,...Object.values(AGENT_BUCKETS).map(x=>path.join(PROJECT_ROOT,x))];
  while (stack.length) {
    const dir = stack.pop();
    try {
      for (const e of fs.readdirSync(dir,{withFileTypes:true})) {
        const file = path.join(dir,e.name);
        if (e.isSymbolicLink()) {
          const row = {file};
          links.push(row);
          try {
            row.target = fs.readlinkSync(file);
            const stat = fs.statSync(file,{bigint:true});
            row.directory = stat.isDirectory();
            row.identity = String(stat.dev) + ':' + stat.ino;
            row.real = fs.realpathSync.native(file);
            fs.accessSync(file,fs.constants.R_OK);
            if (row.directory) fs.opendirSync(file).closeSync();
            row.status = 'ok';
          } catch (err) { row.status = err.code || err.message; }
        } else if (e.isDirectory()) {
          if (buckets.some(x=>samePath(dir,x)) && ['_tools','_archive','archive','_storage'].includes(e.name.toLowerCase())) continue;
          stack.push(file);
        }
      }
    } catch (err) { errors.push({dir,error:err.message}); }
  }
  const issues = links.filter(x=>x.status !== 'ok');
  return {count:links.length,links,issues,errors};
}

function mapLinks(actions) {
  const audit = scanLinks();
  const archives = actions.moveArchivesAndTools.filter(x=>['archive-legacy-dir','archive-codex-legacy'].includes(x.kind));
  const rules = [...actions.promoteProjects,...actions.promoteScatterSessions,...archives]
    .sort((a,b)=>b.from.length-a.from.length);
  function translate(file) {
    for (const rule of rules) {
      const rel = path.relative(rule.from,file);
      if (path.isAbsolute(rel) || rel==='..' || rel.startsWith('..'+path.sep)) continue;
      if (rule.kind==='archive-legacy-dir' && /^deleted(\\|$)/i.test(rel)) return file;
      return path.join(rule.to,rel);
    }
    return file;
  }
  const planned = new Map();
  for (const row of audit.links) {
    row.nextFile = translate(row.file);
    const key = row.nextFile.toLowerCase();
    if (planned.has(key)) planned.get(key).action = row.action = 'conflict';
    planned.set(key,row);
    if (!samePath(row.nextFile,row.file) && present(row.nextFile)) row.action='conflict';
    if (row.action==='conflict') continue;
    if (row.status !== 'ok' || !row.directory || !path.isAbsolute(row.target) || !samePath(row.real,row.target)) continue;
    row.nextTarget = translate(row.target);
    if (samePath(row.target,row.nextTarget)) continue;
    // Node 的 isSymbolicLink 不能区分 Windows 目录符号链接和 Junction。
    const type = require('child_process').execFileSync('powershell.exe',
      ['-NoProfile','-NonInteractive','-Command','(Get-Item -Force -LiteralPath $env:AWO_CHECK_LINK).LinkType'],
      {env:{...process.env,AWO_CHECK_LINK:row.file},encoding:'utf8',windowsHide:true}).trim();
    if (type !== 'Junction') continue;
    row.action = 'redirect';
    if (present(row.nextTarget) ||
        archives.some(a=>present(a.to) && samePath(path.join(a.to,path.relative(a.from,row.target)),row.nextTarget))) {
      row.action = 'conflict';
    }
  }
  return audit;
}

// 原联接保留到新联接验证完成，失败则原位恢复。
function redirectLinks(audit, rollback, quote) {
  const results = [];
  for (const r of audit.links.filter(x=>x.action)) {
    const file = r.nextFile, target = r.nextTarget;
    const out = {file,target,original:r.target,status:r.action};
    results.push(out);
    if (r.action !== 'redirect') continue;
    try {
      const stat = fs.statSync(target,{bigint:true});
      if (!samePath(fs.realpathSync.native(path.dirname(file)),path.dirname(file)) ||
          !samePath(fs.realpathSync.native(target),target) || !stat.isDirectory() ||
          String(stat.dev)+':'+stat.ino !== r.identity || !isJunction(file) ||
          fs.readlinkSync(file)!==r.target) {
        throw Error('联接或目录已改变');
      }
      const tmp = file+'.awo-'+require('crypto').randomUUID();
      fs.renameSync(file,tmp);
      let created = false;
      try {
        fs.symlinkSync(target,file,'junction');
        created = true;
        if (!samePath(fs.realpathSync.native(file),target)) throw Error('新目标不匹配');
        fs.opendirSync(file).closeSync();
        fs.unlinkSync(tmp);
      } catch (err) {
        if (created && isJunction(file) && samePath(fs.readlinkSync(file),target)) fs.unlinkSync(file);
        if (!present(file)) fs.renameSync(tmp,file);
        else throw Error('出现并发冲突，原联接保留在 '+tmp);
        throw err;
      }
      out.status = 'updated';
      rollback.unshift([
        '$entry = Get-Item -Force -LiteralPath '+quote(file),
        "if ($entry.LinkType -ne 'Junction' -or $entry.Target -ne "+quote(target)+") { throw '联接已改变，停止回滚' }",
        '$env:AWO_FILE = '+quote(file),
        '$env:AWO_OLD = '+quote(r.target),
        '$env:AWO_NEW = '+quote(target),
        'node -e '+quote("const fs=require('fs'),{AWO_FILE:f,AWO_OLD:o,AWO_NEW:n}=process.env;if(fs.readlinkSync(f)!==n)throw Error('changed');fs.unlinkSync(f);try{fs.symlinkSync(o,f,'junction')}catch(e){fs.symlinkSync(n,f,'junction');throw e}"),
        "if ($LASTEXITCODE -ne 0) { throw '联接回滚失败' }"
      ]);
    } catch (err) { out.status='error'; out.error=err.message; }
  }
  return results;
}
 
function main() {
  if (process.argv.includes('--doctor') || process.argv.includes('--check-links')) {
    if (process.argv.length !== 3) throw Error('体检不能与其他参数混用');
    const report = scanLinks();
    console.log(JSON.stringify({mode:'doctor',projectRoot:PROJECT_ROOT,...report},null,2));
    if (report.issues.length || report.errors.length) process.exitCode=2;
    return;
  }
  const args = process.argv.slice(2);
  if (args.includes('--repair-link')) {
    if (args[0] !== '--repair-link') throw Error('请将 --repair-link 放在首位');
    return repairLink(args.slice(1));
  }
  const applyMode = args.includes('--apply');
  const includeWorkbuddy = args.includes('--include-workbuddy');
  const stamp = new Date().toISOString().replace(/[:.]/g, '-');

  const plan = buildMigrationPlan({ includeWorkbuddy });

  if (!applyMode) {
    console.log(JSON.stringify({ mode: 'dry-run', projectRoot: PROJECT_ROOT, ...plan }, null, 2));
    return;
  }

  const res = applyMigration(plan, stamp);
  console.log(JSON.stringify({ mode: 'applied', ...res }, null, 2));
}

if (require.main === module) {
  main();
}
