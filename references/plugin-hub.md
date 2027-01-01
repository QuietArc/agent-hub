# 模块二细则：跨 Agent 公共 Skill / MCP / 插件统一仓库（Plugin Hub）

当用户需要集中管理通用 Skill、通用 MCP 或跨平台插件，并同步或回滚到各 AI 客户端 时，严格执行本细则。

---

## 一、真源目录结构与支持矩阵

```text
<HUB_ROOT>\Plugin\
├── skill\                 # 公共 Skill 唯一真源（每个 Skill 一个子目录，含 SKILL.md）
├── mcp\
│   ├── servers.json       # 公共 MCP 统一清单（禁止硬编码明文密钥，使用 ${env:VAR} 占位）
│   └── <mcp-runtime>\     # 绿色可执行 MCP 运行时
├── plugin\                # 跨 Agent 通用插件（各 Agent 专有插件保留在各自目录，不混入）
├── _backup\               # 同名实体目录自动跨盘备份区
├── _archive\              # 卸载或清理出的非联接外壳归档区（不直接物理删除）
└── _tools\
    ├── sync-plugins.cjs   # 一键同步、卸载与体检脚本（v2.0+，基于 templates/sync-plugins-template.cjs）
    └── managed-state.json # 托管状态清单（原子写入 + .bak 损坏自动恢复）
```

### 自动同步支持范围（`sync-plugins.cjs` `TARGETS` 与 `enabledAgents`）
- **当前默认指定管理名单（`--target enabled`，由 `awo-config.json` 控制）**：`antigravity`、`codex`、`claude`、`deepseekharness`（自动检测本机已安装项并同步，未在名单中的客户端如 WorkBuddy 默认不触碰）。
- **其他按需可选目标**：`cursor`（传入 `--target cursor` 时可单独同步）；Gemini CLI 等仅提供全局 Rule 规范。

---

## 二、三类资产双向同步机制

1. **状态安全保护**：`managed-state.json` 采用跨进程文件锁（`plugin-sync.lock`）+ 原子写入 + `.bak` 备份；主文件损坏时自动从 `.bak` 恢复，绝不回退为空对象 `{}` 导致孤儿托管项。
2. **Skill 共享**：
   - **Antigravity（Windows 关键适配）**：Antigravity 的 Go 语言服务在 Windows 上扫描 `skills/` 一级目录时会**静默跳过 NTFS 目录联接（`mklink /J` / Symlink）**。必须通过官方全局清单 `~/.gemini/config/skills.json`（无 BOM UTF-8，写入 `{"entries":[{"path":"<HUB_ROOT>/Plugin/skill"}]}`）零拷贝挂载，并自动清除 `~/.gemini/config/skills/` 下指向公共库的旧 Junction。
   - **Codex / Claude Code / Cursor**：按**单个 Skill 目录**建立目录联接（Windows `mklink /J` / Unix `ln -s`）；遇到同名真实实体目录时默认停止，经核实后显式 --adopt 才备份到 `<HUB_ROOT>\Plugin\_backup\` 再替换为联接；从公共库删除时自动移除联接，绝不触碰专有项（如 Codex 的 `.system`）。
3. **Plugin 共享**：
   - **Antigravity（Windows 关键适配）**：采用「真实一级外壳目录 + 顶层清单拷贝 + 内部子目录联接 + `.sync-managed.json` 托管标记」（`syncShellPluginCollection`），自动跳过含非 frontmatter `README.md` 的 Claude 专用 `agents/` 目录；绝不触碰 非托管专有插件，也严禁手改 `~/.gemini/config/config.json`。
   - **Claude Code**：按单目录联接同步，支持同名备份与双向增删清理。
4. **MCP 共享与 `${env:XXX}` 密钥占位**：
   - 统一维护 `<HUB_ROOT>\Plugin\mcp\servers.json`（严格 JSON 校验，语法错误立即中止，绝不误清空下游配置）。
   - **敏感凭据规范**：在 `servers.json` 中统一写 `"API_KEY": "${env:MY_API_KEY}"`（禁止明文入库）。同步时按端自动处理：
     - **Codex（TOML 托管区块）**：当 `env` 中键值形如 `"VAR": "${env:VAR}"` 时，自动转为原生 `env_vars = ["VAR"]` 从宿主环境透传，不在 `config.toml` 落盘明文；保留 `node_repl` 等专有项。
     - **Claude Code（`~/.claude.json`）**：转为 Claude 原生 `${VAR}` 引用语法。
     - **DeepSeek Harness（`~/.dsh/profiles/desktop/cordis.patch.yml`）**：通过注释托管区块注入 `- insert:` 的 `@deepseek-ai/dsh-mcp-client` 实例（自动适配 `stdio` 与 `streamable-http`），绝不破坏 `dsh-purge`、`dsh-xdpool`、`llm-pi-ai` 等原有配置。
     - **Antigravity / Cursor（JSON）**：从当前系统环境变量展开写入（若环境变量未设置则保留 `${env:VAR}` 占位符，并在 `--doctor` 中给出缺失提醒）。
   - **Windows 设置环境变量与最小示例**（仅在使用带密钥的 MCP 时需要；默认空 `servers.json` 无需配置）：
     ```json
     {
       "mcpServers": {
         "demo-api": {
           "command": "node",
           "args": ["<HUB_ROOT>/Plugin/mcp/demo-server.mjs"],
           "env": { "MY_API_KEY": "${env:MY_API_KEY}" }
         }
       }
     }
     ```
     在 PowerShell 中写入用户级环境变量（设置后需重开终端和 AI 客户端生效），或在系统搜索「编辑账户的环境变量」新建用户变量：
     ```powershell
     [Environment]::SetEnvironmentVariable('MY_API_KEY', '<你的密钥>', 'User')
     ```

---

## 三、日常运维、体检与一键卸载 / 回滚

### 1. 同步与健康体检命令
```powershell
# 同步指定端或全部已安装端
node "<HUB_ROOT>\Plugin\_tools\sync-plugins.cjs" --target antigravity
node "<HUB_ROOT>\Plugin\_tools\sync-plugins.cjs" --target all

# 一键体检（校验 servers.json、可执行路径、${env:XXX} 缺失提醒、联接/清单健康度、线上脚本版本号是否落后于模板、错误日志）
node "<HUB_ROOT>\Plugin\_tools\sync-plugins.cjs" --doctor
```
- **SessionStart 自动触发**：在支持 `SessionStart` Hook 的 Agent 中注册 `--target <agent> --hook`（超时 15 秒，异常写 `sync-error.log`，stdout 返回 `{}`）。
- **识别闭环核验**：同步后确认新会话或 `/skills reload` 可搜到公共 Skill（含 `disable-model-invocation: true` 的 Skill 仅支持 `/` 手动调用，属预期行为）。

### 停用与专有资产保护

- 旧启动脚本也受 `enabledAgents` 限制。空数组表示不自动分发到任何端。手工明确指定目标仍可用于维护。
- 预览的 `linkConflicts` 表示同名联接指向其他来源，`blocked` 表示该端暂停写入。检查联接的完整目标路径。保留专有联接及专有源文件，卸载也只移除已托管且来源一致的入口。
- 成功卸载后该端的公共资产分发标为 `paused`。旧启动脚本、`enabled` 和 `all` 分组都不能自动装回。确认需要重新接入时，先点名单端预览，再运行 `node sync-plugins.cjs --target <agent>`。恢复自动分发还需确保此端在启用名单中。

### 2. 一键卸载与回滚流程（`--uninstall`）
当需要撤除某个 Agent 的公共仓库托管接入时：
1. **自动移除托管资产（保留全部专有项）**：
   ```powershell
   # 移除托管联接、skills.json 条目、外壳目录及 MCP 托管项
   node "<HUB_ROOT>\Plugin\_tools\sync-plugins.cjs" --uninstall --target <agent>

   # 若卸载同时希望恢复此前被自动备份到 _backup\ 的同名原目录，加上 --restore-backup
   node "<HUB_ROOT>\Plugin\_tools\sync-plugins.cjs" --uninstall --target <agent> --restore-backup
   ```
2. **手动撤除 Hook 与全局 Rule（如需彻底停用）**：
   - **Antigravity**：编辑 `~/.gemini/config/hooks.json` 将 `antigravity-plugin-sync` / `antigravity-project-sync` 的 `enabled` 设为 `false`（或移除对应键），并移走 `~/.gemini/config/rules/antigravity-workspace.md`；
   - **Codex**：编辑 `~/.codex/hooks.json` 移除对应命令条目，并从 `~/.codex/AGENTS.md` 移除目录规范段落；
   - **Claude Code**：编辑 `~/.claude/settings.json` 移除 `hooks.SessionStart` / `hooks.Stop` 对应命令，并更新 `~/.claude/CLAUDE.md`。

## 常规同步预览

`node "<HUB_ROOT>\Plugin\_tools\sync-plugins.cjs" --target enabled --dry-run` 只读比较公共清单与托管记录，不写文件、不打印密钥。add、retained、remove 分别对应新增、继续托管与退出托管，occupied 标记同名实体（含插件外壳），skipped 表示该端不分发此类资产。另检查 MCP 托管内容，实际联接用体检核对。不能组合卸载、清理、恢复或 Hook 模式。DeepSeek Harness 同步 Skill 和 MCP，保留专有插件。

## 可选分发与 MCP 冲突

Plugin 下的 _tools/distribution.json 按端列出需要排除的名称。例如 `{"codex":{"skills":["foo"],"plugins":[],"mcp":["bar"]}}`。不创建此文件时维持现有范围。修改后先用 --dry-run 核对 remove 与冲突，再对指定端同步。Antigravity 使用 Skill 排除时会引用 filtered-skills 下按内容生成的副本（通过快速元数据指纹 + `SKILL.md` 内容哈希加速 Hook 检查），自动保留当前视图及最近 3 条可回滚批次引用的快照并回收更早废弃视图；`--rollback --apply` 若遇历史视图缺失会按原清单自动重建，`--doctor` 同步校验挂载视图实体目录与 `SKILL.md` 可读性。默认无排除时直接使用公共目录。

预览比较公共配置渲染结果、客户端托管内容和 managed-state.json 中的上次摘要。JSON 按托管键比较，TOML 和 YAML 按托管块比较。首次升级已有托管内容与公共值一致时，下次正常同步自动记录摘要。local-change 表示本地改动，both-changed 表示两边都改过，unverified 表示缺少可靠基准，unmanaged-collision 表示与未托管配置重名。冲突会在该端开始写入前阻止整批操作。先备份，检查环境变量与双方差异，人工合并至一致或消除重名，再预览和同步。避免把密钥写入日志。

按端预检、回滚、版本和资产清单见[自动维护](automation.md)。

## 本地冲突保护

预览用 `--target enabled --dry-run`。遇到未知参数会停止。反重力公共插件按托管标记中的文件摘要确认上次分发内容。旧标记仅在本地和公共库内容相同时建立基准。额外的本地文件、修改过的文件或专有联接会阻止该端同步及卸载，检查预览的 `review` 提示，保留现场。反重力本地同名 Skill、Codex 托管段外同名 MCP 同样保留。解决冲突前，其他端可单独同步。
