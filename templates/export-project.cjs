#!/usr/bin/env node
'use strict';

/**
 * 项目导出隔离裁剪、元数据/文本脱敏与隐私残留扫描脚本（v3.0 多 AI 共享项目支持）
 * 版本：v3.0.0
 *
 * 设计分工：
 *   - 脚本负责机械且易漏扫的部分：隔离复制（仅 context/ + output/）、排除 temp/_tools/_archive/缓存、
 *     清洗 元数据.json、将文档/日志中的本机路径与常见密钥脱敏、将 .env 转为 .env.example、生成 README_导入说明.md 草稿，
 *     以及输出「代码文件待 AI 语义改写的绝对路径清单」与「最终零残留复扫报告」。
 *   - AI 负责代码工程（.py/.js/.ts/.ps1/.tcl/.cmake 等）内部路径的按语言规范语义改写与语法测试。
 *
 * 用法：
 *   1. 导出并扫描：
 *      node export-project.cjs --source "<项目或会话目录>" --dest "<导出目标目录>" [--keep-transcript]
 *   2. 仅复扫已导出副本（AI 改写完代码路径后的交付前兜底必检）：
 *      node export-project.cjs --scan-only --dest "<导出目标目录>"
 */

const fs = require('fs');
const path = require('path');
const os = require('os');

const SCRIPT_VERSION = '3.0.0';

const EXCLUDED_DIR_NAMES = new Set([
  'temp',
  '_tools',
  '_archive',
  '_backup',
  '_storage',
  '.git',
  '.svn',
  'node_modules',
  '.venv',
  'venv',
  '__pycache__',
  '.pytest_cache',
  '.mypy_cache',
  'build',
  'dist',
  '.next',
  '.nuxt',
  'target',
  '.system_generated',
  'browser_sandbox',
  'scratch',
  '.xil',
  '.workbuddy-ai',
  '.idea',
  '.vscode',
]);

function isExcludedDirName(name) {
  const lower = String(name || '').toLowerCase();
  if (EXCLUDED_DIR_NAMES.has(name) || EXCLUDED_DIR_NAMES.has(lower)) return true;
  if (lower.startsWith('.pptx-build-')) return true;
  if (lower.includes('.convert-') && lower.startsWith('.')) return true;
  return false;
}

const EXCLUDED_FILE_EXTS = new Set([
  '.aux',
  '.log',
  '.out',
  '.toc',
  '.synctex.gz',
  '.fdb_latexmk',
  '.fls',
  '.pyc',
  '.pyo',
  '.lock',
  '.bak',
]);

// 文档/配置类后缀：脚本可直接安全替换其中的本机路径展示文本与常见密钥
const DOC_TEXT_EXTS = new Set([
  '.md',
  '.txt',
  '.jsonl',
  '.csv',
  '.tsv',
]);

// 代码/脚本/工程配置后缀：脚本不硬替其中的路径（防止破坏语法或转义），而是精确报告行号交由 AI 做语义级可移植改写
const CODE_OR_CONFIG_EXTS = new Set([
  '.js',
  '.cjs',
  '.mjs',
  '.ts',
  '.tsx',
  '.jsx',
  '.vue',
  '.py',
  '.ps1',
  '.bat',
  '.cmd',
  '.sh',
  '.bash',
  '.tcl',
  '.xdc',
  '.c',
  '.cc',
  '.cpp',
  '.h',
  '.hpp',
  '.java',
  '.go',
  '.rs',
  '.json',
  '.yaml',
  '.yml',
  '.toml',
  '.ini',
  '.cfg',
  '.cmake',
  '.mk',
  '.html',
  '.css',
]);

const BINARY_REVIEW_EXTS = new Set([
  '.png',
  '.jpg',
  '.jpeg',
  '.webp',
  '.gif',
  '.bmp',
  '.pdf',
  '.docx',
  '.xlsx',
  '.pptx',
  '.zip',
  '.7z',
]);

const META_PATH_KEYS_TO_STRIP = new Set([
  'sourceDir',
  'sourceTranscriptPath',
  'transcriptPath',
  'transcript_path',
  'artifactDirectoryPath',
  'workspacePaths',
  'rolloutPath',
  'rollout_path',
  'cwd',
]);

function ensureDir(dirPath) {
  if (!fs.existsSync(dirPath)) fs.mkdirSync(dirPath, { recursive: true });
}

function escapeRegExp(s) {
  return String(s).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function buildSensitiveMatchers() {
  const homeDir = os.homedir();
  let username = process.env.USERNAME || process.env.USER || path.basename(homeDir);
  try { username = os.userInfo().username || username; } catch { /* 受限环境可能不提供用户信息 */ }
  const hostname = os.hostname() || '';
  // 同时覆盖原始路径、JSON 转义路径和本地文件 URL。
  function paths(...values) {
    const variants = new Set();
    for (const value of values.filter(Boolean)) {
      const abs = path.resolve(value);
      if (abs === path.parse(abs).root) continue;
      const slash = abs.replace(/\\/g,'/');
      const url = require('node:url').pathToFileURL(abs).href;
      for (const v of [abs,abs.replace(/\\/g,'\\\\'),slash,url,decodeURI(url),url.replace(/([A-Z]):/i,'$1%3A')]) {
        variants.add(v);
        variants.add(v.replace(/ /g,'%20'));
      }
    }
    return new RegExp([...variants].sort((a,b)=>b.length-a.length).map(escapeRegExp).join('|') || '(?!)','gi');
  }
  const base = (path.basename(__dirname) === '_tools' ? path.resolve(__dirname, '../..') : path.join(require('node:os').homedir(), 'AgentHub'));
  const userPattern = paths(homeDir, process.env.USERPROFILE);
  const projectRootPattern = paths(process.env.AWO_PROJECT_ROOT || path.join(base,'Project'));
  const pluginRootPattern = paths(process.env.AI_AGENT_PLUGIN_ROOT || path.join(base,'Plugin'));
  const genericAiAgentPattern = paths(base);

  // 常见密钥特征
  const secretPatterns = [
    { name: 'OpenAI/Anthropic/Generic sk- key', re: /\bsk-[A-Za-z0-9_-]{20,}\b/g },
    { name: 'GitHub Token', re: /\bgh[pousr]_[A-Za-z0-9]{25,}\b/g },
    { name: 'Google API Key', re: /\bAIza[0-9A-Za-z_-]{32,}\b/g },
    { name: 'AWS Access Key', re: /\bAKIA[0-9A-Z]{16}\b/g },
    { name: 'Slack Token', re: /\bxox[baprs]-[0-9A-Za-z-]{20,}\b/g },
    { name: 'Bearer JWT/Token', re: /\bBearer\s+[A-Za-z0-9._~+/-]{24,}\b/g },
    { name: 'Private Key Header', re: /-----BEGIN (?:RSA |EC |OPENSSH |PRIVATE )?PRIVATE KEY-----/g },
    {
      name: 'DB Connection Password',
      re: /\b(?:postgres|postgresql|mysql|mongodb(?:\+srv)?|redis):\/\/[^:\s/]+:[^@\s/]+@[^\s"']+/gi,
    },
  ];

  // 硬编码绝对路径通用检测（用于扫描 output/ 代码中的任何写死盘符或 用户主目录 路径）
  const hardcodedAbsPathRe =
    /(?:[A-Za-z]:(?:\\\\|\\|\/)[^\s"'`<>|?*，。；：）\]]+|\/(?:Users|home)\/[A-Za-z0-9._-]+\/[^\s"'`<>|?*]+)/g;

  const privateIpRe =
    /\b(?:192\.168\.\d{1,3}\.\d{1,3}|10\.\d{1,3}\.\d{1,3}\.\d{1,3}|172\.(?:1[6-9]|2\d|3[01])\.\d{1,3}\.\d{1,3})\b/g;

  return {
    username,
    hostname,
    homeDir,
    userPattern,
    projectRootPattern,
    pluginRootPattern,
    genericAiAgentPattern,
    secretPatterns,
    hardcodedAbsPathRe,
    privateIpRe,
  };
}

function isSessionFolder(dirPath) {
  // v3.0 精确识别会话目录：包含 context/元数据.json 或 context/对话记录.md，或同时具备 context/ + (output/ | temp/)，避免把含 output 子目录的普通工程源码误判为单次会话
  if (
    fs.existsSync(path.join(dirPath, 'context', '元数据.json')) ||
    fs.existsSync(path.join(dirPath, 'context', '对话记录.md'))
  ) {
    return true;
  }
  const hasContext = fs.existsSync(path.join(dirPath, 'context'));
  const hasOutputOrTemp =
    fs.existsSync(path.join(dirPath, 'output')) || fs.existsSync(path.join(dirPath, 'temp'));
  return hasContext && hasOutputOrTemp;
}

function sanitizeMetaJson(metaFilePath) {
  try {
    const raw = JSON.parse(fs.readFileSync(metaFilePath, 'utf8').replace(/^\uFEFF/, ''));
    const cleaned = {};
    for (const [k, v] of Object.entries(raw)) {
      if (META_PATH_KEYS_TO_STRIP.has(k)) continue;
      cleaned[k] = v;
    }
    fs.writeFileSync(metaFilePath, JSON.stringify(cleaned, null, 2) + '\n', 'utf8');
    return true;
  } catch (_) {
    return false;
  }
}

function convertDotEnvToExample(envFilePath, destExamplePath) {
  const lines = fs.readFileSync(envFilePath, 'utf8').split(/\r?\n/);
  const out = lines.map((line) => {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith('#')) return line;
    const eqIdx = line.indexOf('=');
    if (eqIdx === -1) return line;
    const key = line.slice(0, eqIdx).trim();
    return `${key}=<YOUR_${key.toUpperCase()}_HERE>`;
  });
  fs.writeFileSync(destExamplePath, out.join('\n') + '\n', 'utf8');
}

function redactDocText(content, matchers) {
  let text = content;
  // 先替换更具体的路径，再替换泛化路径
  text = text.replace(matchers.projectRootPattern, '<PROJECT_ROOT>');
  text = text.replace(matchers.pluginRootPattern, '<PLUGIN_ROOT>');
  text = text.replace(matchers.genericAiAgentPattern, '<WORKSPACE_ROOT>');
  text = text.replace(matchers.userPattern, '<USER_HOME>');

  // 将残留的本地盘符 file:/// 链接转为文件名/相对提示
  text = text.replace(/file:\/\/\/[A-Za-z](?::|%3A)\/([^\s)]+)/gi, (_, rel) => {
    const decoded = (() => {
      try {
        return decodeURIComponent(rel);
      } catch (_) {
        return rel;
      }
    })();
    return `./${path.basename(decoded.replace(/#.*$/, ''))}`;
  });

  // 替换其他任意残留的本机用户名出现（如 C:/Users/<user> 变体）
  if (matchers.username && matchers.username.length >= 2) {
    const winUserSlash = new RegExp(
      `([\\/\\\\]Users[\\/\\\\])${escapeRegExp(matchers.username)}(?=[\\/\\\\"'\`\\s]|$)`,
      'gi'
    );
    text = text.replace(winUserSlash, '$1<USER>');
  }

  if (matchers.hostname && matchers.hostname.length >= 3) {
    const hostRe = new RegExp(`\\b${escapeRegExp(matchers.hostname)}\\b`, 'gi');
    text = text.replace(hostRe, '<REDACTED_HOST>');
  }

  text = text.replace(matchers.privateIpRe, '<REDACTED_PRIVATE_IP>');

  for (const sp of matchers.secretPatterns) {
    text = text.replace(sp.re, '<REDACTED_SECRET>');
  }
  return text;
}

function copyFilteredTree(srcDir, destDir, options, stats) {
  if (!fs.existsSync(srcDir)) return;
  ensureDir(destDir);

  for (const entry of fs.readdirSync(srcDir, { withFileTypes: true })) {
    if (entry.isSymbolicLink()) continue;
    const name = entry.name;
    const lower = name.toLowerCase();
    const srcPath = path.join(srcDir, name);
    const destPath = path.join(destDir, name);

    if (entry.isDirectory()) {
      if (isExcludedDirName(name)) {
        stats.excludedDirs.push(srcPath);
        continue;
      }
      copyFilteredTree(srcPath, destPath, options, stats);
      continue;
    }

    if (!entry.isFile()) continue;

    if (lower === '.awo-restored.json') continue;
    // 默认剔除 context/transcript.jsonl
    if (lower === 'transcript.jsonl' && !options.keepTranscript) {
      stats.excludedFiles.push(srcPath);
      continue;
    }
    if (lower.endsWith('_full.jsonl')) {
      stats.excludedFiles.push(srcPath);
      continue;
    }

    // .env 转为 .env.example，绝不拷贝真实 .env
    if (lower === '.env' || (lower.startsWith('.env.') && !lower.endsWith('.example'))) {
      const exampleDest = path.join(destDir, `${name}.example`);
      convertDotEnvToExample(srcPath, exampleDest);
      stats.convertedEnvFiles.push({ from: srcPath, to: exampleDest });
      continue;
    }

    const ext = path.extname(lower);
    if (EXCLUDED_FILE_EXTS.has(ext) || lower.endsWith('.synctex.gz')) {
      stats.excludedFiles.push(srcPath);
      continue;
    }

    fs.copyFileSync(srcPath, destPath);
    stats.copiedFilesCount++;

    if (name === '元数据.json') {
      sanitizeMetaJson(destPath);
      stats.cleanedMetaFiles.push(destPath);
      continue;
    }

    if (name === '项目索引.json') {
      const raw = fs.readFileSync(destPath, 'utf8');
      fs.writeFileSync(destPath, redactDocText(raw, options.matchers), 'utf8');
      stats.cleanedMetaFiles.push(destPath);
      continue;
    }

    if (DOC_TEXT_EXTS.has(ext)) {
      const raw = fs.readFileSync(destPath, 'utf8');
      const redacted = redactDocText(raw, options.matchers);
      if (redacted !== raw) {
        fs.writeFileSync(destPath, redacted, 'utf8');
        stats.redactedDocFiles.push(destPath);
      }
    }
  }
}

function exportSessionFolder(sessionSrc, sessionDest, options, stats) {
  for (const sub of ['context', 'output']) {
    const srcSub = path.join(sessionSrc, sub);
    if (fs.existsSync(srcSub)) {
      copyFilteredTree(srcSub, path.join(sessionDest, sub), options, stats);
    }
  }
  stats.exportedSessions.push(path.basename(sessionDest));
}

function looksLikelyTextBuffer(buf) {
  const len = Math.min(buf.length, 4096);
  for (let i = 0; i < len; i++) {
    if (buf[i] === 0) return false;
  }
  return true;
}

/**
 * 扫描导出目录中的所有文本与附件：
 * - codePathsToRewrite：output/ 代码文件中发现的本机绝对路径（需 AI 做语义改写）
 * - residuals：所有文件中残留的本机用户名路径、工作区固定前缀、内网 IP、常见密钥格式
 * - manualReviewAttachments：uploads/ 或二进制截图/PDF 提醒人工抽检
 */
function scanExportDirectory(exportRoot, matchers) {
  const residuals = [];
  const codePathsToRewrite = [];
  const manualReviewAttachments = [];

  function walk(curDir) {
    if (!fs.existsSync(curDir)) return;
    for (const entry of fs.readdirSync(curDir, { withFileTypes: true })) {
      const full = path.join(curDir, entry.name);
      const rel = path.relative(exportRoot, full);
      if (entry.isDirectory()) {
        walk(full);
        continue;
      }
      if (!entry.isFile()) continue;

      const ext = path.extname(entry.name.toLowerCase());
      const inUploads = rel.split(/[\\/]+/).some((seg) => seg.toLowerCase() === 'uploads');
      if (inUploads || BINARY_REVIEW_EXTS.has(ext)) {
        if (inUploads) {
          manualReviewAttachments.push(rel);
        }
        if (BINARY_REVIEW_EXTS.has(ext)) continue;
      }

      const stat = fs.statSync(full);
      if (stat.size > 10 * 1024 * 1024) continue;
      const buf = fs.readFileSync(full);
      if (!looksLikelyTextBuffer(buf)) continue;

      const text = buf.toString('utf8');
      const lines = text.split(/\r?\n/);
      const isCodeFile = CODE_OR_CONFIG_EXTS.has(ext);

      for (let idx = 0; idx < lines.length; idx++) {
        const line = lines[idx];
        const lineNo = idx + 1;

        // 1. 检查本机用户名 / 原工作区路径残留
        const personalChecks = [
          { type: 'user-home-path', re: matchers.userPattern },
          { type: 'workspace-project-path', re: matchers.projectRootPattern },
          { type: 'workspace-plugin-path', re: matchers.pluginRootPattern },
          { type: 'workspace-root-path', re: matchers.genericAiAgentPattern },
          { type: 'private-ip', re: matchers.privateIpRe },
        ];
        for (const chk of personalChecks) {
          chk.re.lastIndex = 0;
          const m = chk.re.exec(line);
          if (m) {
            residuals.push({
              file: rel,
              line: lineNo,
              type: chk.type,
              snippet: m[0].slice(0, 120),
            });
          }
        }

        // 2. 检查常见密钥残留
        for (const sp of matchers.secretPatterns) {
          sp.re.lastIndex = 0;
          const sm = sp.re.exec(line);
          if (sm) {
            residuals.push({
              file: rel,
              line: lineNo,
              type: `secret:${sp.name}`,
              snippet: `${sm[0].slice(0, 8)}...<MASKED>`,
            });
          }
        }

        // 3. 检查代码/脚本/工程配置中的任意硬编码绝对路径（提示 AI 按语言规范改写）
        if (isCodeFile) {
          matchers.hardcodedAbsPathRe.lastIndex = 0;
          let pm;
          while ((pm = matchers.hardcodedAbsPathRe.exec(line)) !== null) {
            codePathsToRewrite.push({
              file: rel,
              line: lineNo,
              matchedPath: pm[0].slice(0, 140),
            });
          }
        }
      }
    }
  }

  walk(exportRoot);
  return {
    residualCount: residuals.length,
    codeHardcodedPathCount: codePathsToRewrite.length,
    manualReviewAttachmentsCount: manualReviewAttachments.length,
    residuals,
    codePathsToRewrite,
    manualReviewAttachments,
  };
}

function writeImportReadmeIfMissing(exportRoot, projectTitle, exportedSessions) {
  const readmePath = path.join(exportRoot, 'README_导入说明.md');
  if (fs.existsSync(readmePath)) return readmePath;

  const sessionLines =
    exportedSessions.length > 0
      ? exportedSessions.map((s) => `- \`${s}/\`（含 \`context/\` 对话背景与 \`output/\` 正式交付物）`).join('\n')
      : '- `context/` 与 `output/`';

  const content = `# ${projectTitle} · 导出包导入与使用说明

本导出包已剔除底层临时缓存（\`temp/\`）与本机隐私路径，可直接跨电脑打开运行或交由任意 AI 客户端无缝接手。

## 1. 目录清单

${sessionLines}

## 2. 环境与配置说明

- 如目录下包含 \`.env.example\`，请复制为 \`.env\` 并填入你自己的配置或密钥。
- 如项目脚本依赖外部专业工具链（如编译器、SDK、EDA 工具），可通过环境变量或脚本顶部提示配置安装路径。

## 3. 在任意 AI 客户端中无缝接手（提示词示例）

将本文件夹作为工作区打开后，新建会话发送以下提示词：

> 请先阅读本目录下的 \`README_导入说明.md\` 以及对应会话子目录中的 \`context/对话记录.md\` 和 \`output/\` 产出文件，了解此前背景与当前进度，然后继续帮我推进。
`;
  fs.writeFileSync(readmePath, content, 'utf8');
  return readmePath;
}

function parseArgs() {
  const args = process.argv.slice(2);
  const out = {
    source: '',
    dest: '',
    scanOnly: false,
    keepTranscript: false,
    version: false,
  };
  for (let i = 0; i < args.length; i++) {
    if (args[i] === '--source' && args[i + 1]) {
      out.source = args[++i];
    } else if (args[i] === '--dest' && args[i + 1]) {
      out.dest = args[++i];
    } else if (args[i] === '--scan-only') {
      out.scanOnly = true;
    } else if (args[i] === '--keep-transcript') {
      out.keepTranscript = true;
    } else if (args[i] === '--version') {
      out.version = true;
    }
  }
  return out;
}

function main() {
  const opts = parseArgs();
  if (opts.version) {
    console.log(SCRIPT_VERSION);
    return;
  }

  const matchers = buildSensitiveMatchers();

  if (opts.scanOnly) {
    if (!opts.dest || !fs.existsSync(opts.dest)) {
      console.error('用法错误: --scan-only 需要有效的 --dest "<已导出目录>"');
      process.exitCode = 1;
      return;
    }
    const destAbs = path.resolve(opts.dest);
    const scan = scanExportDirectory(destAbs, matchers);
    const clean = scan.residualCount === 0 && scan.codeHardcodedPathCount === 0;
    console.log(
      JSON.stringify(
        {
          version: SCRIPT_VERSION,
          mode: 'scan-only',
          dest: destAbs,
          cleanForDelivery: clean,
          ...scan,
        },
        null,
        2
      )
    );
    process.exitCode = clean ? 0 : 2;
    return;
  }

  if (!opts.source || !opts.dest) {
    console.error(
      '用法: node export-project.cjs --source "<待导出项目或会话目录>" --dest "<独立导出副本目录>" [--keep-transcript]'
    );
    process.exitCode = 1;
    return;
  }

  const srcAbs = path.resolve(opts.source);
  const destAbs = path.resolve(opts.dest);

  if (!fs.existsSync(srcAbs)) {
    console.error(`源目录不存在: ${srcAbs}`);
    process.exitCode = 1;
    return;
  }

  // 安全红线：严禁直接覆写原目录，也严禁把导出目录建在源目录的被遍历子树中导致破坏或死循环
  const srcLower = srcAbs.toLowerCase();
  const destLower = destAbs.toLowerCase();
  if (srcLower === destLower || srcLower.startsWith(destLower + path.sep)) {
    console.error(`安全拦截: 导出目标目录 "${destAbs}" 不得等于或包含源目录 "${srcAbs}"！`);
    process.exitCode = 1;
    return;
  }
  if (destLower.startsWith(srcLower + path.sep)) {
    // 仅允许输出到源目录中某个会话的 output/<export_dir>（且复制前快照列表防止递归），否则拦截
    const relInside = destAbs.slice(srcAbs.length + 1);
    const segs = relInside.split(/[\\/]+/);
    if (!segs.some((s) => s.toLowerCase() === 'output')) {
      console.error(
        `安全拦截: 若导出目标位于源项目内，必须放在某个会话的 output\\ 子目录下，当前为: ${destAbs}`
      );
      process.exitCode = 1;
      return;
    }
  }

  ensureDir(destAbs);

  const stats = {
    copiedFilesCount: 0,
    exportedSessions: [],
    cleanedMetaFiles: [],
    redactedDocFiles: [],
    convertedEnvFiles: [],
    excludedDirs: [],
    excludedFiles: [],
  };

  const copyOpts = { keepTranscript: opts.keepTranscript, matchers };

  if (isSessionFolder(srcAbs)) {
    // 单会话导出（仅 context/ + output/）
    exportSessionFolder(srcAbs, destAbs, copyOpts, stats);
  } else {
    // v3.0 顶层多 AI 共享项目导出：
    //   - 对一级子目录中的会话目录：仅导出 context/ + output/（自动剔除 temp/）
    //   - 对一级子目录中的公共源码/工程目录与根目录文件（如 项目说明.md、协作日志.md、项目索引.json、公共源码）：完整按过滤与脱敏规则导出！
    const entries = fs.readdirSync(srcAbs, { withFileTypes: true });
    for (const entry of entries) {
      if (entry.isSymbolicLink()) continue;
      const childSrc = path.join(srcAbs, entry.name);
      if (childSrc.toLowerCase() === destLower) continue;

      if (entry.isDirectory()) {
        if (isExcludedDirName(entry.name)) {
          stats.excludedDirs.push(childSrc);
          continue;
        }
        if (isSessionFolder(childSrc)) {
          exportSessionFolder(childSrc, path.join(destAbs, entry.name), copyOpts, stats);
        } else {
          // 项目根目录下的公共源码 / 公共文档子目录
          copyFilteredTree(childSrc, path.join(destAbs, entry.name), copyOpts, stats);
        }
      } else if (entry.isFile()) {
        const lower = entry.name.toLowerCase();
        const ext = path.extname(lower);
        if (EXCLUDED_FILE_EXTS.has(ext) || lower.endsWith('_full.jsonl')) {
          stats.excludedFiles.push(childSrc);
          continue;
        }
        if (lower === '.env' || (lower.startsWith('.env.') && !lower.endsWith('.example'))) {
          const exampleDest = path.join(destAbs, `${entry.name}.example`);
          convertDotEnvToExample(childSrc, exampleDest);
          stats.convertedEnvFiles.push({ from: childSrc, to: exampleDest });
          continue;
        }
        const childDest = path.join(destAbs, entry.name);
        fs.copyFileSync(childSrc, childDest);
        stats.copiedFilesCount++;
        if (entry.name === '项目索引.json') {
          const raw = fs.readFileSync(childDest, 'utf8');
          fs.writeFileSync(childDest, redactDocText(raw, matchers), 'utf8');
          stats.cleanedMetaFiles.push(childDest);
        } else if (DOC_TEXT_EXTS.has(ext)) {
          const raw = fs.readFileSync(childDest, 'utf8');
          const redacted = redactDocText(raw, matchers);
          if (redacted !== raw) {
            fs.writeFileSync(childDest, redacted, 'utf8');
            stats.redactedDocFiles.push(childDest);
          }
        }
      }
    }
  }

  const readmePath = writeImportReadmeIfMissing(
    destAbs,
    path.basename(srcAbs),
    stats.exportedSessions
  );
  const scan = scanExportDirectory(destAbs, matchers);

  console.log(
    JSON.stringify(
      {
        version: SCRIPT_VERSION,
        mode: 'export',
        source: srcAbs,
        dest: destAbs,
        readmeGenerated: readmePath,
        cleanForDelivery: scan.residualCount === 0 && scan.codeHardcodedPathCount === 0,
        stats: {
          copiedFilesCount: stats.copiedFilesCount,
          exportedSessions: stats.exportedSessions,
          cleanedMetaCount: stats.cleanedMetaFiles.length,
          redactedDocCount: stats.redactedDocFiles.length,
          convertedEnvFiles: stats.convertedEnvFiles,
          excludedDirsCount: stats.excludedDirs.length,
          excludedFilesCount: stats.excludedFiles.length,
        },
        scan,
      },
      null,
      2
    )
  );
}

if (require.main === module) {
  main();
}

module.exports = {
  SCRIPT_VERSION,
  buildSensitiveMatchers,
  redactDocText,
  scanExportDirectory,
};
