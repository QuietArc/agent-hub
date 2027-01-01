'use strict';
const fs = require('fs');
const path = require('path');
const os = require('os');
const crypto = require('crypto');
const { isDesktopProcessRunning, normalizeWinPath, samePath, writeJsonAtomic } = require('../core/common.cjs');

/**
 * 2. Codex 适配器：state_5.sqlite + .codex-global-state.json + .codex-global-state.sqlite
 */

function dropRoots(projects, target, removedIds) {
  let changed = false;
  for (const [id,info] of Object.entries(projects)) {
    if (!Array.isArray(info?.rootPaths)) continue;
    const keep = info.rootPaths.filter(p => !samePath(p,target));
    if (keep.length === info.rootPaths.length) continue;
    if (keep.length) info.rootPaths = keep;
    else {
      delete projects[id];
      if (removedIds) removedIds.add(id);
    }
    changed = true;
  }
  return changed;
}

const codexAdapter = {
  key: 'codex',
  isInstalled(cfg) {
    const codexHome = process.env.CODEX_HOME || path.join(cfg.home, '.codex');
    return fs.existsSync(codexHome);
  },
  readProjects(cfg, verifyRemoval = false) {
    const home = process.env.CODEX_HOME || path.join(cfg.home,'.codex');
    const map = new Map(), bySource = {}, sourceMaps = {}, sources = [];
    const files = {json:'.codex-global-state.json',main:'state_5.sqlite',sidebar:'.codex-global-state.sqlite'};
    let corrupt = false;
    let legacyJsonMigrated = false;
    function add(key,id,root,name) {
      if (typeof root !== 'string' || !path.isAbsolute(root)) throw Error('项目路径异常');
      const norm=normalizeWinPath(root), index=norm.toLowerCase();
      bySource[key].add(index);
      if (!sourceMaps[key].has(index)) sourceMaps[key].set(index,{id,name:name||path.basename(norm),path:norm});
    }
    function roots(key,list) {
      if (!list || typeof list!=='object' || Array.isArray(list)) throw Error('项目清单形态异常');
      for (const [id,info] of Object.entries(list)) {
        if (!Array.isArray(info?.rootPaths) || !info.rootPaths.length) throw Error('项目根目录列表异常');
        for (const root of info.rootPaths) add(key,id,root,info.name);
      }
    }
    function query(key,db) {
      if (key==='main') {
        for(const r of db.prepare('SELECT p.id, p.name, r.path FROM projects p JOIN project_roots r ON p.id=r.project_id').all())
          add(key,r.id,r.path,r.name);
      } else {
        const rows=db.prepare("SELECT value FROM settings WHERE key='local-projects'").all();
        if (!rows.length) throw Error('侧栏尚未就绪');
        for (const row of rows) roots(key,JSON.parse(row.value));
      }
    }
    for (const [key,leaf] of Object.entries(files)) {
      const file=path.join(home,leaf);
      if (!fs.existsSync(file)) continue;
      sources.push(key);
      if (key==='sidebar' && !verifyRemoval) continue;
      bySource[key]=new Set();
      sourceMaps[key]=new Map();
      try {
        if (!fs.lstatSync(file).isFile()) throw Error('清单文件类型异常');
        if (key==='json') {
          const obj=JSON.parse(fs.readFileSync(file,'utf8').replace(/^\uFEFF/,''));
          if (Array.isArray(obj?.['electron-completed-local-data-migration-ids']) &&
              obj['electron-completed-local-data-migration-ids'].some(x=>typeof x==='string' && x.includes('local-projects'))) {
            legacyJsonMigrated = true;
          }
          if (!Object.hasOwn(obj,'local-projects') && !cfg.codexSources?.includes('json')) continue;
          roots(key,obj['local-projects']);
        } else if (key==='main' && !verifyRemoval && cfg.codexSnapshot?.file===file) {
          query(key,cfg.codexSnapshot.db);
        } else {
          const tmp=path.join(os.tmpdir(),'awo-codex-'+crypto.randomUUID()+'.sqlite');
          try {
            for (const ext of ['','-wal','-shm']) if (!ext || fs.existsSync(file+ext))
              fs.copyFileSync(file+ext,tmp+ext,fs.constants.COPYFILE_EXCL);
            const db=new (require('node:sqlite').DatabaseSync)(tmp,{readOnly:true});
            try {query(key,db);} finally {db.close();}
          } finally {
            for(const ext of ['','-wal','-shm']) try {fs.unlinkSync(tmp+ext);} catch (_) {}
          }
        }
      } catch (_) {corrupt=true;}
    }
    const absent=(cfg.codexSources||[]).filter(k=>!sources.includes(k));
    if (absent.length) corrupt=true;
    // 新版 Codex 完成 local-projects 迁移后仅写双 SQLite，不再持续更新旧 JSON；双 SQLite 均存在时以 SQLite 为权威源。
    const useSqliteOnly = legacyJsonMigrated && sources.includes('main') && sources.includes('sidebar');
    const activeSources = useSqliteOnly ? Object.keys(sourceMaps).filter(k=>k!=='json') : Object.keys(sourceMaps);
    for (const key of activeSources) {
      for (const [index,entry] of sourceMaps[key].entries()) {
        if (!map.has(index)) map.set(index,entry);
      }
    }
    return {reliable:!corrupt && activeSources.length>0,corrupt,projectsByPath:map,
      totalRecords:map.size,sources,activeSources,legacyJsonMigrated:useSqliteOnly,bySource,absent};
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
        (p) => Array.isArray(p?.rootPaths) && p.rootPaths.some(r=>samePath(r,normPath))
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
            (p) => Array.isArray(p?.rootPaths) && p.rootPaths.some(r=>samePath(r,normPath))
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
        db.exec('BEGIN IMMEDIATE');
        try {
          const hits = db.prepare('SELECT project_id,path FROM project_roots').all()
            .filter(r => samePath(r.path,normPath));
          for (const hit of hits) {
            db.prepare('DELETE FROM project_roots WHERE project_id = ? AND path = ?').run(hit.project_id,hit.path);
            db.prepare('DELETE FROM projects WHERE id = ? AND NOT EXISTS (SELECT 1 FROM project_roots WHERE project_id = ?)').run(hit.project_id,hit.project_id);
            removed = true;
          }
          db.exec('COMMIT');
        } catch (e) { db.exec('ROLLBACK'); throw e; }
      } finally {
        db.close();
      }
    }

    const gsJsonPath = path.join(codexHome, '.codex-global-state.json');
    if (fs.existsSync(gsJsonPath)) {
      const gs = JSON.parse(fs.readFileSync(gsJsonPath, 'utf8'));
      const lp = gs['local-projects'] || {};
      if (dropRoots(lp,normPath)) {
        writeJsonAtomic(gsJsonPath,gs,{skipBackup:true});
        removed = true;
      }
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
          if (dropRoots(lpObj,normPath,removedUiIds)) {
            removed = true;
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
