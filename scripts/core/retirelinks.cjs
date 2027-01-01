'use strict';
// 仅处理迁移工具创建的三种旧入口布局。归档标记由调用方严格校验。
const fs = require('node:fs');
const path = require('node:path');
const {execFileSync} = require('node:child_process');
const buckets = ['Codex', 'Antigravity', 'Workbuddy AI'];
const stat = file => fs.lstatSync(file, {throwIfNoEntry:false, bigint:true});

function candidate(cfg, bucket, name, dest) {
  if (!cfg.bucketLower.has(bucket.toLowerCase()) || stat(dest)) return;
  const parent = path.join(cfg.projectRoot, bucket);
  if (!stat(parent)?.isDirectory()) return;
  const file = path.join(parent, name);
  const before = stat(file);
  if (!before?.isSymbolicLink()) return;
  const target = fs.readlinkSync(file);
  if (!path.isAbsolute(target) || path.relative(target,dest) !== '') return;
  // Node 将符号链接和目录联接都标为 isSymbolicLink，额外确认 Windows 类型。
  const type = execFileSync('powershell.exe', ['-NoProfile','-NonInteractive','-Command',
    '(Get-Item -LiteralPath $env:AWO_CHECK_LINK -Force -ErrorAction Stop).LinkType'],
    {windowsHide:true,timeout:5000,encoding:'utf8',env:{...process.env,AWO_CHECK_LINK:file}});
  if (type.trim() !== 'Junction') return;
  const after = stat(file);
  if (!after?.isSymbolicLink() || before.ino !== after.ino || before.dev !== after.dev ||
      !stat(parent)?.isDirectory() || fs.readlinkSync(file) !== target || stat(dest)) return;
  return file;
}

function retireLinks(cfg, archive, apply, logInfo) {
  const result = {links:[], errors:[]};
  if (process.platform !== 'win32') return result;
  const {meta,dest,src} = archive;
  const name = meta.projectName;
  if (!Number.isFinite(Date.parse(meta.deletedDetectedAt)) ||
      !(Date.parse(meta.purgeAfter) > Date.parse(meta.deletedDetectedAt))) return result;
  for (const bucket of buckets) {
    try {
      const file = candidate(cfg, bucket, name, dest);
      if (!file) continue;
      if (apply) {
        // 只解除单个已核实的联接，绝不遍历或递归删除。
        fs.unlinkSync(file);
        logInfo(cfg, '已解除归档项目旧联接 ' + file + ' -> ' + dest + ' 归档 ' + path.basename(src));
      }
      result.links.push({file,target:dest,archive:path.basename(src),removed:apply});
    } catch (e) {
      result.errors.push({bucket,name,error:e.code || e.message});
      if (apply) logInfo(cfg, '归档旧联接留待复查 ' + bucket + '/' + name + ' ' + e.message);
    }
  }
  return result;
}
module.exports = {retireLinks};
