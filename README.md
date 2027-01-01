<div align="center">

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="./assets/banner-showcase-dark.svg">
  <img alt="Agent Hub" src="./assets/banner-showcase-light.svg" width="100%">
</picture>

<br>

**让同一台 Windows 电脑上的多个 AI 客户端共用项目、自动接力，并单源分发 Skill、MCP 与插件。**

<p><code>v3.5.5</code> · <code>Agent Skills</code> · <code>Windows</code> · <code>Node.js 24</code> · <code>Zero-Deps</code></p>

<p>
  <a href="#使用示例对话即触发">使用示例</a> ·
  <a href="#安装与上手">安装与上手</a> ·
  <a href="#支持的客户端">支持客户端</a> ·
  <a href="#核心设计">核心设计</a> ·
  <a href="#安全提示">安全提示</a>
</p>

</div>

---

## 使用示例：对话即触发

`agent-hub` 采用 `SKILL.md` 渐进式加载：平时客户端只读头部元数据，命中场景时才按需读取对应细则并执行本地脚本；配置 Hook 后日常维护在回合结束时静默完成。

**跨端接力协作**

```text
你    ❯ 继续完善这个测距项目，刚才在另一个 AI 客户端里做完前半段了。
Agent ❯ 已读项目根目录 项目说明.md 与 协作日志.md 最近 5 条，定位到上次产出。
        本次直接沿用公共源码目录继续修改，收工前追加交接记录并刷新项目索引。
```

**搜历史与多端体检**

```text
你    ❯ 帮我搜一下之前做过的 "接口重试" 方案，顺便体检一下工作区。
Agent ❯ 调用 awo.cjs --search "接口重试" 检索现存标题、项目名与 对话记录.md，
        再运行 awo.cjs --doctor 只读汇总项目、会话、联接、插件、锁与备份状态。
```

**脱敏导出与误删找回**

```text
你    ❯ 导出项目发给同学 / 把刚才误删的会话从回收站恢复。
Agent ❯ 导出时走三段式闭环：export-project.cjs 裁剪脱敏 → 语义改写副本路径 → --scan-only 复扫；
        恢复时先运行 --bin 与 --restore-session 预览归属与原路径，确认后再加 --apply。
```

## 安装与上手

### 让 AI 直接安装（推荐）

打开 Antigravity、Codex、Claude Code 或 DeepSeek Harness，直接发送：

```text
帮我安装这个 Skill：https://github.com/QuietArc/agent-hub
完整保留 scripts/、templates/ 与 references/ 同级目录，先检查环境再预览配置，不要直接修改我现有的客户端设置。
```

### 作为 Skill 手动安装

克隆仓库（`git clone https://github.com/QuietArc/agent-hub.git`），把完整的 `agent-hub` 文件夹放入客户端技能目录，**保留同级的 `scripts/`、`templates/` 与 `references/`**。客户端读取 [SKILL.md](SKILL.md) 即可获得操作指引。已手动安装时，避免向同一客户端重复分发同名 Skill。

### 初始化工作区（5 行命令）

在仓库根目录打开 PowerShell。安装目录必须位于仓库外且尚不存在（不会改动客户端配置、不创建 Hook，也不自动分发插件）：

```powershell
node --version
node scripts/check-release.cjs
$Hub = Join-Path $HOME 'AgentHub'
node scripts/setup.cjs "$Hub"
node "$Hub\Project\_tools\sync-session.cjs" --self-test
```

可将 `$Hub` 改为任意空闲且父目录可写的路径；省略参数时默认安装在主目录下的 `AgentHub`。安装失败时先检查新目录内已生成的内容，再换一个空闲路径重试。

<details>
<summary><strong>接入一个客户端（3 步配置）</strong></summary>

1. **缩小启用名单**：在 `Project\_tools\awo-config.json` 中将 `enabledAgents` 缩小到目标客户端（如 `["codex"]`；模板默认列出四端）。若曾设置 `AWO_PROJECT_ROOT`、`AWO_BASE_DIR`、`AWO_CONFIG_FILE` 或 `AI_AGENT_PLUGIN_ROOT`，先核对它们是否指向其他工作区。
2. **先预览再写入**：核对源、目标与冲突后再备份并去掉 `--dry-run` 执行：

```powershell
node "$Hub\Plugin\_tools\sync-plugins.cjs" --target codex --dry-run
```

3. **配置规则与 Hook**：按 [客户端适配](references/agent-adapters.md) 配置对应客户端。文档中的 `<HUB_ROOT>` 代表实际安装目录（JSON 内用正斜杠或转义反斜杠）。全局规则模板另需替换以下占位符，保留已有设置：
   - `{{ROOT_DIR}}` → `<HUB_ROOT>\Project` 目录
   - `{{AGENT_NAME}}` → 客户端显示名（如 `Codex`）
   - `{{AGENT_KEY}}` → 客户端键名（如 `codex`）

> 公共 Skill 真源位于 `Plugin\skill\agent-hub`，工具从安装目录自动推导路径，换终端后直接调用即可。

</details>

---

## 支持的客户端

| 客户端 | 同步能力 | 核心适配机制 | 默认状态 |
| :--- | :--- | :--- | :--- |
| **Antigravity** (2.0 / CLI) | Rule · Hook · 项目 · 会话 · Skill · Plugin · MCP | `skills.json` 清单挂载，外壳目录 + 子目录联接，环境变量写入 JSON | 默认启用 |
| **Codex** (OpenAI 26.12+) | Rule · Hook · 项目 · 会话 · Skill · MCP | `state_5.sqlite` 双写，保留 `.system` 与 `node_repl`，TOML 透传 `env_vars` | 默认启用 |
| **Claude Code** | Rule · Hook · 项目 · 会话 · Skill · Plugin · MCP | `.claude.json` 项目注册，单目录联接，原生 `${VAR}` 引用 | 默认启用 |
| **DeepSeek Harness** | Rule · 项目 · 会话 · Skill · MCP | Node 24 原生多帧 zstd 直解，`cordis.patch.yml` 托管区块，无外部 Stop Hook | 默认启用 |
| **Cursor** | Rule · Hook（新版）· Skill · MCP | 仅显式 `--target cursor` 时分发，SQLite 需只读副本 | 可选手动 |
| **Gemini CLI** | 仅全局 Rule 规范 | 仅维护 `~/.gemini/GEMINI.md`，不接入 `sync-plugins.cjs` | 仅规范 |

> Antigravity 与 Gemini CLI 共用 `~/.gemini`，同时安装时切勿把 Gemini CLI 配置写入 `~/.gemini/config/`。完整路径与 Hook 片段见 [客户端适配](references/agent-adapters.md)。

## 核心设计

```text
<HUB_ROOT>\
├── Project\                         # 项目与会话总根目录
│   ├── _tools\                      # sync-session / sync-projects / awo / export-project
│   ├── _archive\                    # deleted-projects\ · deleted\<agent>\ · dup\（均 7 天）
│   ├── <共享项目名>\                 # 顶层共享，含 项目说明.md · 协作日志.md · 项目索引.json
│   └── <客户端名>\<会话名>\          # 无项目散聊桶 -> {context, output, temp}
└── Plugin\                          # 跨客户端公共资产唯一真源
    ├── skill\ | mcp\servers.json | plugin\
    └── _tools\ | _backup\ | _archive\
```

<details>
<summary><strong>跨端接力与纯标题防冲突</strong></summary>

打开 `<HUB_ROOT>\Project\<项目名>` 自动归入顶层共享项目；未打开项目则按端分桶。会话目录使用纯标题命名，重名自动追加尾缀避让，归属仅记录在 `context\元数据.json` 与 `项目索引.json`。可通过 `awo.cjs --changes` / `--capture` 跟踪公共文件与 Git HEAD 变更，详见 [项目协作](references/multi-agent-collab.md) 与 [会话同步](references/session-sync.md)。

</details>

<details>
<summary><strong>Windows Junction 破局与历史链接迁移</strong></summary>

在 Windows 上，Antigravity 的 Go 服务会跳过一级 NTFS Junction。Skills 改用无 BOM UTF-8 清单 `skills.json` 挂载；Plugins 采用真实外壳目录 + 子目录联接 + `.sync-managed.json` 标记，不手改 `config.json`。旧项目迁移用 `migrate-v2-to-v3.cjs` 保留旧路径 Junction，并支持 `--doctor` 与 `--repair-link`，详见 [迁移与修复](references/migration.md)。

</details>

<details>
<summary><strong>MCP 零明文与冲突预检</strong></summary>

`Plugin\mcp\servers.json` 统一用 `${env:VAR}` 引用环境变量，语法错误立即中止。同步时自动转为各端原生语法（Codex `env_vars` / Claude `${VAR}` / DeepSeek `cordis.patch.yml` / Antigravity 与 Cursor 宿主展开）。运行 `sync-plugins.cjs --target enabled --dry-run` 可在写入前拦截冲突，也支持 `distribution.json` 按端排除，详见 [插件管理](references/plugin-hub.md)。

</details>

<details>
<summary><strong>60s 二次确认与 7 天回收站</strong></summary>

整项目移除默认采用 `any-agent-archive`：同一端连续两次可靠读取缺失且间隔至少 `60` 秒才移入 `_archive\deleted-projects\`；原端重现、读取失败或目录突变为全空都会取消或熔断。单会话严格按 `元数据.json` 的 `agent` 字段隔离归档。正常归档保留 7 天，恢复前先预览再加 `--apply`，详见 [恢复细则](references/recovery.md)。

</details>

<details>
<summary><strong>三段式脱敏导出与零残留复扫</strong></summary>

`export-project.cjs` 先生成隔离副本，仅保留项目公共成果与各会话 `context/`、`output/`，排除 `temp/`、缓存与默认剔除 `transcript.jsonl`，清洗本机路径并把 `.env` 转为 `.env.example`；再在副本内按语言语义改写代码绝对路径；最后运行 `--scan-only` 复扫常见敏感残留，并人工抽检 `uploads/` 附件，详见 [导出说明](references/export.md)。

</details>

## 安全提示

- 启用同步前请先备份，建议在演示工作区完成试用。
- 整项目移除需同端间隔 **≥60 秒** 两次可靠确认才归档；单会话严格按 `agent` 归属隔离。
- 正常归档默认保留 **7 天**，到期可能永久删除；元数据异常项不会按修改时间自动清理。
- 工作区可能含完整对话、本机路径与配置。仅发布仓库内文件，密钥一律用 `${env:VAR}`，导出后人工复查附件与文本。
- 升级时先在新目录验证并按 [维护流程](references/maintenance.md) 备份合并；停用时先解除 Hook，用 `--dry-run` 核对当前托管状态后（`--dry-run` 不可与 `--uninstall` 组合），再执行 `sync-plugins.cjs --uninstall --target <agent>`（可选 `--restore-backup`），保留项目与归档数据。

<details>
<summary><strong>开发者验证与发布</strong></summary>

```powershell
node scripts/check-release.cjs
node tests/public.cjs
node tests/regression.cjs
node tests/safety.cjs
node tests/automation.cjs
node tests/project-lifecycle.cjs
node tests/protections.cjs
node scripts/build.cjs
```

测试使用临时目录与模拟客户端，不修改真实配置；其他操作系统未验证。修改 `scripts/` 源码后运行 `node scripts/build.cjs` 重新生成 `templates/` 下的 3 个单文件模板（校验可用 `--check`）。新增文件需人工审查并更新 `scripts/release-files.json`。`check-release.cjs` 不检查 Git 历史、远端或提交者信息。

</details>

<details>
<summary><strong>全部参考文档</strong></summary>

- [SKILL.md](SKILL.md)：技能操作总入口与任务路由
- [客户端适配](references/agent-adapters.md)：规则路径、Hook 片段与各端注意事项
- [会话同步](references/session-sync.md)：目录归档、原子锁、短标题与补同步
- [项目协作](references/multi-agent-collab.md)：共享项目协议、双向注册与交接检测
- [插件管理](references/plugin-hub.md)：Skill / MCP / 插件同步、排除清单与卸载
- [自动维护](references/automation.md)：历史检索、资产版本锁定、批次回滚
- [恢复细则](references/recovery.md)：待复核状态、整项目与单会话原位恢复
- [导出说明](references/export.md)：三段式脱敏导出与 `--scan-only` 复扫
- [维护流程](references/maintenance.md)：构建、测试、部署与全局体检
- [迁移与修复](references/migration.md)：旧布局迁移、Junction 重定向与历史链接修复

</details>

---

仍有问题请[提交 Issue](https://github.com/QuietArc/agent-hub/issues)，附上 Windows / Node.js / 目标客户端版本、问题现象与脱敏日志。请勿上传 `servers.json`、`.env`、客户端配置文件、原始会话日志、`.awo-history` 备份或任何 API Key / Token；敏感信息处理见 [SECURITY.md](SECURITY.md)。

[MIT License](LICENSE)
