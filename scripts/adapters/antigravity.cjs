'use strict';
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { normalizeWinPath, samePath, ensureDir, writeJsonAtomic } = require('../core/common.cjs');

function toAntigravityFolderUri(winPath) {
  const norm = normalizeWinPath(winPath).replace(/\\/g, '/');
  const m = norm.match(/^([A-Za-z]):\/(.*)$/);
  if (!m) return `file:///${encodeURI(norm)}`;
  const driveLower = m[1].toLowerCase();
  const encodedRest = m[2]
    .split('/')
    .map((seg) => encodeURIComponent(seg))
    .join('/');
  return `file:///${driveLower}%3A/${encodedRest}`;
}

function fromAntigravityFolderUri(uri) {
  if (typeof uri !== 'string' || !uri.startsWith('file:///')) return '';
  try {
    let p = decodeURIComponent(uri.slice('file:///'.length));
    if (!/^[a-zA-Z]:[\\/]/.test(p)) return '';
    p = p.replace(/\//g, '\\');
    return normalizeWinPath(p);
  } catch (_) {
    return '';
  }
}

function extractAntigravityResourceUri(r) {
  if (!r || typeof r !== 'object') return '';
  return r.folderUri || r.gitFolder?.folderUri || r.localFolder?.folderUri || '';
}

/**
 * 1. Antigravity 适配器：~/.gemini/config/projects/<uuid>.json
 */
const antigravityAdapter = {
  key: 'antigravity',
  isInstalled(cfg) {
    return fs.existsSync(path.join(cfg.home, '.gemini', 'config'));
  },
  readProjects(cfg) {
    const dir = path.join(cfg.home, '.gemini', 'config', 'projects');
    const map = new Map(); // normPathLower -> { id, name, path, filePath, raw }
    if (!fs.existsSync(dir)) return { reliable: true, projectsByPath: map, totalRecords: 0 };

    let reliable = true;
    let totalRecords = 0;
    for (const f of fs.readdirSync(dir)) {
      if (!f.endsWith('.json')) continue;
      const fp = path.join(dir, f);
      try {
        const obj = JSON.parse(fs.readFileSync(fp, 'utf8'));
        if (obj && obj.sidecar) continue; // 跳过系统 sidecar 虚拟项目
        totalRecords++;
        const resArr =
          obj && obj.projectResources && Array.isArray(obj.projectResources.resources)
            ? obj.projectResources.resources
            : [];
        if (!resArr.length) reliable=false;
        for (const r of resArr) {
          const p = fromAntigravityFolderUri(extractAntigravityResourceUri(r));
          if (!p) reliable=false;
          if (p) {
            map.set(p.toLowerCase(), {
              id: obj.id || path.basename(f, '.json'),
              name: obj.name || path.basename(p),
              path: p,
              filePath: fp,
              raw: obj,
            });
          }
        }
      } catch (_) { reliable = false; }
    }
    return { reliable, corrupt:!reliable, projectsByPath: map, totalRecords };
  },
  registerProject(cfg, projName, projPath) {
    const dir = path.join(cfg.home, '.gemini', 'config', 'projects');
    ensureDir(dir);
    const targetUri = toAntigravityFolderUri(projPath);
    const legacyAgyPath = path.join(cfg.projectRoot, 'Antigravity', projName);

    // 仅迁移确实指向该项目的旧联接，保留普通散聊入口。
    for (const f of fs.readdirSync(dir)) {
      if (!f.endsWith('.json')) continue;
      const fp = path.join(dir, f);
      try {
        const obj = JSON.parse(fs.readFileSync(fp, 'utf8'));
        if (obj && obj.sidecar) continue;
        const resArr = obj?.projectResources?.resources || [];
        if (resArr.length !== 1) continue;
        const firstPath = resArr[0] ? fromAntigravityFolderUri(extractAntigravityResourceUri(resArr[0])) : '';
        const legacy = samePath(firstPath,legacyAgyPath) &&
          fs.lstatSync(path.dirname(legacyAgyPath),{throwIfNoEntry:false})?.isDirectory() &&
          fs.lstatSync(legacyAgyPath,{throwIfNoEntry:false})?.isSymbolicLink() &&
          samePath(path.resolve(path.dirname(legacyAgyPath),fs.readlinkSync(legacyAgyPath)),projPath);
        if (samePath(firstPath,projPath) || legacy) {
          obj.name = projName;
          obj.projectResources = { resources: [{ folderUri: targetUri }] };
          writeJsonAtomic(fp, obj, { skipBackup: true });
          return obj.id;
        }
      } catch (_) {}
    }

    const id = crypto.randomUUID();
    const record = {
      id,
      name: projName,
      projectResources: {
        resources: [{ folderUri: targetUri }],
      },
      permissionGrants: { v2Migrated: true },
      settings: {},
      isWorkspaceOnly: false,
    };
    writeJsonAtomic(path.join(dir, `${id}.json`), record, { skipBackup: true });
    return id;
  },
  unregisterProject(cfg, projPath) {
    const dir = path.join(cfg.home, '.gemini', 'config', 'projects');
    if (!fs.existsSync(dir)) return false;
    let removed = false;
    for (const f of fs.readdirSync(dir)) {
      if (!f.endsWith('.json')) continue;
      const fp = path.join(dir, f);
      try {
        const obj = JSON.parse(fs.readFileSync(fp, 'utf8'));
        if (obj && obj.sidecar) continue;
        const resArr = obj?.projectResources?.resources || [];
        if (!Array.isArray(resArr)) continue;
        const keep = resArr.filter(r => !samePath(fromAntigravityFolderUri(extractAntigravityResourceUri(r)),projPath));
        if (keep.length === resArr.length) continue;
        if (keep.length) {
          obj.projectResources.resources = keep;
          writeJsonAtomic(fp,obj,{skipBackup:true});
        } else {
          fs.unlinkSync(fp);
        }
        removed = true;
      } catch (_) {}
    }
    return removed;
  },
};

module.exports = { antigravityAdapter, toAntigravityFolderUri, fromAntigravityFolderUri };
