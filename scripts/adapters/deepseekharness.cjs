'use strict';
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { isDesktopProcessRunning, normalizeWinPath, samePath, ensureDir, writeJsonAtomic } = require('../core/common.cjs');


/**
 * 4. DeepSeek Harness 适配器：~/.dsh/storages/workspace.json
 */
const deepseekHarnessAdapter = {
  key: 'deepseekharness',
  isInstalled(cfg) {
    const dshHome = process.env.DSH_HOME || path.join(cfg.home, '.dsh');
    return fs.existsSync(dshHome);
  },
  readProjects(cfg) {
    const dshHome = process.env.DSH_HOME || path.join(cfg.home, '.dsh');
    const fp = path.join(dshHome, 'storages', 'workspace.json');
    const map = new Map();
    if (!fs.existsSync(fp)) return { reliable: false, projectsByPath: map, totalRecords: 0 };
    try {
      const obj = JSON.parse(fs.readFileSync(fp, 'utf8'));
      const wsTable = obj?.tables?.workspaces;
      if (!wsTable || typeof wsTable!=='object' || Array.isArray(wsTable)) throw Error('工作区清单异常');
      for (const [id, info] of Object.entries(wsTable)) {
        if (typeof info?.path!=='string' || !path.isAbsolute(info.path)) throw Error('工作区路径异常');
        const norm = normalizeWinPath(info.path);
        map.set(norm.toLowerCase(), {
          id,
          name: info.title || path.basename(norm),
          path: norm,
        });
      }
      return { reliable: true, projectsByPath: map, totalRecords: map.size };
    } catch (_) {
      return { reliable: false, corrupt:true, projectsByPath: map, totalRecords: 0 };
    }
  },
  registerProject(cfg, projName, projPath) {
    const dshHome = process.env.DSH_HOME || path.join(cfg.home, '.dsh');
    if (isDesktopProcessRunning('DeepSeek Harness')) {
      return null; // DSH 进程打开时延后写入，防止内存缓存覆写
    }
    const fp = path.join(dshHome, 'storages', 'workspace.json');
    ensureDir(path.dirname(fp));
    const obj = fs.existsSync(fp)
      ? JSON.parse(fs.readFileSync(fp, 'utf8'))
      : {
          unit: { name: 'workspace', version: 2 },
          global: {
            initialized: true,
            defaultWorkspaceId: null,
            workspaceIds: [],
            archivedSessionIds: [],
            pinnedSessionIds: [],
          },
          tables: { workspaces: {} },
        };

    obj.global = obj.global || { workspaceIds: [] };
    obj.global.workspaceIds = Array.isArray(obj.global.workspaceIds)
      ? obj.global.workspaceIds
      : [];
    obj.tables = obj.tables || {};
    obj.tables.workspaces = obj.tables.workspaces || {};

    const norm = normalizeWinPath(projPath);
    for (const [id, info] of Object.entries(obj.tables.workspaces)) {
      if (samePath(info?.path, norm)) {
        if (!obj.global.workspaceIds.includes(id)) {
          obj.global.workspaceIds.push(id);
          writeJsonAtomic(fp, obj);
        }
        return id;
      }
    }

    const id = crypto.randomUUID();
    const nowIso = new Date().toISOString();
    obj.tables.workspaces[id] = {
      path: norm,
      title: projName,
      sessionIds: [],
      createdAt: nowIso,
      updatedAt: nowIso,
    };
    obj.global.workspaceIds.push(id);
    if (
      !obj.global.defaultWorkspaceId ||
      !obj.tables.workspaces[obj.global.defaultWorkspaceId]
    ) {
      obj.global.defaultWorkspaceId = id;
    }
    writeJsonAtomic(fp, obj);
    return id;
  },
  unregisterProject(cfg, projPath) {
    const dshHome = process.env.DSH_HOME || path.join(cfg.home, '.dsh');
    if (isDesktopProcessRunning('DeepSeek Harness')) return false;
    const fp = path.join(dshHome, 'storages', 'workspace.json');
    if (!fs.existsSync(fp)) return false;

    const obj = JSON.parse(fs.readFileSync(fp, 'utf8'));
    const wsTable = obj?.tables?.workspaces || {};
    const removedIds = new Set();
    for (const [id, info] of Object.entries(wsTable)) {
      if (samePath(info?.path, projPath)) {
        delete wsTable[id];
        removedIds.add(id);
      }
    }
    if (removedIds.size === 0) return false;

    if (Array.isArray(obj?.global?.workspaceIds)) {
      obj.global.workspaceIds = obj.global.workspaceIds.filter((id) => !removedIds.has(id));
    }
    if (removedIds.has(obj?.global?.defaultWorkspaceId)) {
      obj.global.defaultWorkspaceId = obj.global.workspaceIds[0] || null;
    }
    writeJsonAtomic(fp, obj);
    return true;
  },
};

module.exports = { deepseekHarnessAdapter };
