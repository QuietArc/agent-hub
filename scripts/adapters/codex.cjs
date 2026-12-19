'use strict';
const fs = require('fs');
const path = require('path');
const os = require('os');
const crypto = require('crypto');
const { isDesktopProcessRunning, normalizeWinPath, samePath, writeJsonAtomic } = require('../core/common.cjs');

/**
 * 2. Codex 适配器：state_5.sqlite + .codex-global-state.json + .codex-global-state.sqlite
 */

const codexAdapter = {
  key: 'codex',
  isInstalled(cfg) {
    const codexHome = process.env.CODEX_HOME || path.join(cfg.home, '.codex');
    return fs.existsSync(codexHome);
  },
  readProjects(cfg) {
    const codexHome = process.env.CODEX_HOME || path.join(cfg.home, '.codex');
    const gsJsonPath = path.join(codexHome, '.codex-global-state.json');
    const state5Path = path.join(codexHome, 'state_5.sqlite');
    const map = new Map();

    // 优先只读读取 .codex-global-state.json（与桌面侧栏 UI 直接对应，且零锁冲突）
    let readOk = false, partial = false;
    if (fs.existsSync(gsJsonPath)) {
      try {
        const gs = JSON.parse(fs.readFileSync(gsJsonPath, 'utf8'));
        const lp = gs['local-projects'] || {};
        readOk = true;
        for (const [id, info] of Object.entries(lp)) {
          const rp = Array.isArray(info?.rootPaths) ? info.rootPaths[0] : '';
          if (rp) {
            const norm = normalizeWinPath(rp);
            map.set(norm.toLowerCase(), { id, name: info.name || path.basename(norm), path: norm });
          }
        }
      } catch (_) { partial = true; }
    }

    if (fs.existsSync(state5Path)) {
      try {
        const { DatabaseSync } = require('node:sqlite');
        const tmp = path.join(os.tmpdir(), `awo-cdx-proj-${process.pid}-${Date.now()}.sqlite`);
        fs.copyFileSync(state5Path, tmp);
        for (const ext of ['-wal', '-shm']) {
          if (fs.existsSync(state5Path + ext)) fs.copyFileSync(state5Path + ext, tmp + ext);
        }
        const db = new DatabaseSync(tmp, { readOnly: true });
        try {
          const rows = db
            .prepare(
              'SELECT p.id, p.name, r.path FROM projects p JOIN project_roots r ON p.id = r.project_id'
            )
            .all();
          readOk = true;
          for (const r of rows) {
            if (!r.path) continue;
            const norm = normalizeWinPath(r.path);
            if (!map.has(norm.toLowerCase())) {
              map.set(norm.toLowerCase(), { id: r.id, name: r.name, path: norm });
            }
          }
        } finally {
          db.close();
          for (const ext of ['', '-wal', '-shm']) {
            try {
              if (fs.existsSync(tmp + ext)) fs.unlinkSync(tmp + ext);
            } catch (_) {}
          }
        }
      } catch (_) { partial = true; }
    }

    return { reliable: readOk && !partial, projectsByPath: map, totalRecords: map.size };
  },
  registerProject(cfg, projName, projPath) {
    const codexHome = process.env.CODEX_HOME || path.join(cfg.home, '.codex');
    if (isDesktopProcessRunning('^Codex$')) {
      return null; // Codex 主 UI 运行时延后到关闭或下次空闲时写入 SQLite，防止并发写锁
    }
    const normPath = normalizeWinPath(projPath);
    const nowMs = Date.now();
    const uiId = crypto.randomUUID();
    const srvId = crypto.randomUUID();

    // 1. state_5.sqlite
    const state5Path = path.join(codexHome, 'state_5.sqlite');
    let actualSrvId = srvId;
    if (fs.existsSync(state5Path)) {
      const { DatabaseSync } = require('node:sqlite');
      const db = new DatabaseSync(state5Path);
      try {
        const existing = db
          .prepare('SELECT project_id, path FROM project_roots')
          .all()
          .find((r) => samePath(r.path, normPath));
        if (existing) {
          actualSrvId = existing.project_id;
        } else {
          const maxPosRow = db.prepare('SELECT COALESCE(MAX(position), 0) AS m FROM projects').get();
          const nextPos = Number(maxPosRow?.m || 0) + 1;
          db.prepare(
            "INSERT INTO projects (id, name, metadata, position, created_at_ms, updated_at_ms) VALUES (?, ?, '{}', ?, ?, ?)"
          ).run(actualSrvId, projName, nextPos, nowMs, nowMs);
          db.prepare(
            'INSERT INTO project_roots (project_id, position, path) VALUES (?, 0, ?)'
          ).run(actualSrvId, normPath);
        }
      } finally {
        db.close();
      }
    }

    // 2. .codex-global-state.json
    const gsJsonPath = path.join(codexHome, '.codex-global-state.json');
    let actualUiId = uiId;
    if (fs.existsSync(gsJsonPath)) {
      const gs = JSON.parse(fs.readFileSync(gsJsonPath, 'utf8'));
      gs['local-projects'] = gs['local-projects'] || {};
      const found = Object.values(gs['local-projects']).find(
        (p) => Array.isArray(p?.rootPaths) && samePath(p.rootPaths[0], normPath)
      );
      if (found) {
        actualUiId = found.id;
      } else {
        gs['local-projects'][actualUiId] = {
          id: actualUiId,
          name: projName,
          rootPaths: [normPath],
          createdAt: nowMs,
          updatedAt: nowMs,
        };
        writeJsonAtomic(gsJsonPath, gs, { skipBackup: true });
      }
    }

    // 3. .codex-global-state.sqlite
    const gsDbPath = path.join(codexHome, '.codex-global-state.sqlite');
    if (fs.existsSync(gsDbPath)) {
      const { DatabaseSync } = require('node:sqlite');
      const db = new DatabaseSync(gsDbPath);
      try {
        // local-projects
        const lpRow = db
          .prepare("SELECT scope, value FROM settings WHERE key = 'local-projects' LIMIT 1")
          .get();
        if (lpRow) {
          const lpObj = JSON.parse(lpRow.value || '{}');
          const existsInDb = Object.values(lpObj).some(
            (p) => Array.isArray(p?.rootPaths) && samePath(p.rootPaths[0], normPath)
          );
          if (!existsInDb) {
            lpObj[actualUiId] = {
              id: actualUiId,
              name: projName,
              rootPaths: [normPath],
              createdAt: nowMs,
              updatedAt: nowMs,
            };
            db.prepare("UPDATE settings SET value = ? WHERE scope = ? AND key = 'local-projects'").run(
              JSON.stringify(lpObj),
              lpRow.scope
            );
          }
        }
        // app-server-project-id-by-legacy-project-id-by-host
        const mapRow = db
          .prepare(
            "SELECT scope, value FROM settings WHERE key = 'app-server-project-id-by-legacy-project-id-by-host' LIMIT 1"
          )
          .get();
        if (mapRow) {
          const hostMap = JSON.parse(mapRow.value || '{}');
          const hostKey = Object.keys(hostMap)[0] || `local:${codexHome}`;
          hostMap[hostKey] = hostMap[hostKey] || {};
          hostMap[hostKey][actualUiId] = actualSrvId;
          db.prepare(
            "UPDATE settings SET value = ? WHERE scope = ? AND key = 'app-server-project-id-by-legacy-project-id-by-host'"
          ).run(JSON.stringify(hostMap), mapRow.scope);
        }
        // unified-sidebar-project-order-v1
        const ordRow = db
          .prepare(
            "SELECT scope, value FROM settings WHERE key = 'unified-sidebar-project-order-v1' LIMIT 1"
          )
          .get();
        if (ordRow) {
          const ordArr = JSON.parse(ordRow.value || '[]');
          const tag = `codex:project:${actualUiId}`;
          if (!ordArr.includes(tag)) {
            ordArr.push(tag);
            db.prepare(
              "UPDATE settings SET value = ? WHERE scope = ? AND key = 'unified-sidebar-project-order-v1'"
            ).run(JSON.stringify(ordArr), ordRow.scope);
          }
        }
      } finally {
        db.close();
      }
    }

    return actualUiId;
  },
  unregisterProject(cfg, projPath) {
    const codexHome = process.env.CODEX_HOME || path.join(cfg.home, '.codex');
    if (isDesktopProcessRunning('^Codex$')) return false;
    const normPath = normalizeWinPath(projPath);
    let removed = false;
    const removedUiIds = new Set();

    const state5Path = path.join(codexHome, 'state_5.sqlite');
    if (fs.existsSync(state5Path)) {
      const { DatabaseSync } = require('node:sqlite');
      const db = new DatabaseSync(state5Path);
      try {
        const hits = db
          .prepare('SELECT project_id, path FROM project_roots')
          .all()
          .filter((r) => samePath(r.path, normPath));
        for (const h of hits) {
          db.prepare('DELETE FROM project_roots WHERE project_id = ?').run(h.project_id);
          db.prepare('DELETE FROM projects WHERE id = ?').run(h.project_id);
          removed = true;
        }
      } finally {
        db.close();
      }
    }

    const gsJsonPath = path.join(codexHome, '.codex-global-state.json');
    if (fs.existsSync(gsJsonPath)) {
      const gs = JSON.parse(fs.readFileSync(gsJsonPath, 'utf8'));
      const lp = gs['local-projects'] || {};
      for (const [id, info] of Object.entries(lp)) {
        if (Array.isArray(info?.rootPaths) && samePath(info.rootPaths[0], normPath)) {
          delete lp[id];
          removedUiIds.add(id);
          removed = true;
        }
      }
      if (removedUiIds.size > 0) writeJsonAtomic(gsJsonPath, gs, { skipBackup: true });
    }

    const gsDbPath = path.join(codexHome, '.codex-global-state.sqlite');
    if (fs.existsSync(gsDbPath)) {
      const { DatabaseSync } = require('node:sqlite');
      const db = new DatabaseSync(gsDbPath);
      try {
        const lpRow = db
          .prepare("SELECT scope, value FROM settings WHERE key = 'local-projects' LIMIT 1")
          .get();
        if (lpRow) {
          const lpObj = JSON.parse(lpRow.value || '{}');
          let dirty = false;
          for (const [id, info] of Object.entries(lpObj)) {
            if (Array.isArray(info?.rootPaths) && samePath(info.rootPaths[0], normPath)) {
              delete lpObj[id];
              removedUiIds.add(id);
              dirty = true;
              removed = true;
            }
          }
          if (dirty) {
            db.prepare("UPDATE settings SET value = ? WHERE scope = ? AND key = 'local-projects'").run(
              JSON.stringify(lpObj),
              lpRow.scope
            );
          }
        }
        if (removedUiIds.size > 0) {
          const ordRow = db
            .prepare(
              "SELECT scope, value FROM settings WHERE key = 'unified-sidebar-project-order-v1' LIMIT 1"
            )
            .get();
          if (ordRow) {
            const ordArr = JSON.parse(ordRow.value || '[]').filter(
              (tag) => !Array.from(removedUiIds).some((id) => tag === `codex:project:${id}`)
            );
            db.prepare(
              "UPDATE settings SET value = ? WHERE scope = ? AND key = 'unified-sidebar-project-order-v1'"
            ).run(JSON.stringify(ordArr), ordRow.scope);
          }
        }
      } finally {
        db.close();
      }
    }

    return removed;
  },
};

module.exports = { codexAdapter };
