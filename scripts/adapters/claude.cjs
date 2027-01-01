'use strict';
const fs = require('fs');
const path = require('path');
const { normalizeWinPath, samePath, writeJsonAtomic } = require('../core/common.cjs');

/**
 * 3. Claude Code 适配器：~/.claude.json 的 projects["<路径>"]
 */
const claudeAdapter = {
  key: 'claude',
  isInstalled(cfg) {
    return (
      fs.existsSync(path.join(cfg.home, '.claude')) ||
      fs.existsSync(path.join(cfg.home, '.claude.json'))
    );
  },
  readProjects(cfg) {
    const fp = path.join(cfg.home, '.claude.json');
    const map = new Map();
    if (!fs.existsSync(fp)) return { reliable: false, projectsByPath: map, totalRecords: 0 };
    try {
      const obj = JSON.parse(fs.readFileSync(fp, 'utf8'));
      const projs=obj?.projects ?? {};
      if (!obj || Array.isArray(obj) || typeof obj!=='object' || typeof projs!=='object' ||
          Array.isArray(projs) || obj.projects===null) throw Error('项目清单异常');
      for (const k of Object.keys(projs)) {
        const norm = normalizeWinPath(k);
        if (norm) map.set(norm.toLowerCase(), { id: norm, name: path.basename(norm), path: norm });
      }
      return { reliable: true, projectsByPath: map, totalRecords: map.size };
    } catch (_) {
      return { reliable: false, corrupt:true, projectsByPath: map, totalRecords: 0 };
    }
  },
  registerProject(cfg, _projName, projPath) {
    const fp = path.join(cfg.home, '.claude.json');
    const obj = fs.existsSync(fp) ? JSON.parse(fs.readFileSync(fp, 'utf8')) : {};
    if (!obj.projects || typeof obj.projects !== 'object' || Array.isArray(obj.projects)) {
      obj.projects = {};
    }
    const norm = normalizeWinPath(projPath);
    const exists = Object.keys(obj.projects).some((k) => samePath(k, norm));
    if (!exists) {
      obj.projects[norm] = {
        allowedTools: [],
        history: [],
        hasTrustDialogAccepted: true,
      };
      writeJsonAtomic(fp, obj);
    }
    return norm;
  },
  unregisterProject(cfg, projPath) {
    const fp = path.join(cfg.home, '.claude.json');
    if (!fs.existsSync(fp)) return false;
    const obj = JSON.parse(fs.readFileSync(fp, 'utf8'));
    if (!obj.projects || typeof obj.projects !== 'object') return false;
    let removed = false;
    for (const k of Object.keys(obj.projects)) {
      if (samePath(k, projPath)) {
        delete obj.projects[k];
        removed = true;
      }
    }
    if (removed) writeJsonAtomic(fp, obj);
    return removed;
  },
};

module.exports = { claudeAdapter };
