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
