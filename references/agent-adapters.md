# 主流 Agent 适配速查表

在为目标 Agent 部署 `agent-hub` 时，先对照下表确定其 **全局 Rule 路径**、**Hook 配置方式** 与 **会话日志来源**；具体字段名以本机实测为准。

| Agent | 全局 Rule 路径 | 生命周期 Hook 配置 | 原始会话日志 / 轨迹常见位置 | 备注 |
| :--- | :--- | :--- | :--- | :--- |
| **Antigravity 2.0 / CLI** | `~/.gemini/config/rules/*.md`（头部加 `trigger: always_on`） | `~/.gemini/config/hooks.json`（`Stop` 事件为 Flat 数组，stdout 返回 `{}`） | `~/.gemini/antigravity/brain/<uuid>/.system_generated/logs/transcript.jsonl` 与 `transcript_full.jsonl` | Hook stdin 提供 `conversationId`、`workspacePaths`、`transcriptPath`、`artifactDirectoryPath` |
| **Claude Code** | `~/.claude/CLAUDE.md` | `~/.claude/settings.json` 中的 `hooks.Stop`（命令型 hook） | `~/.claude/projects/<encoded-cwd>/<session-id>.jsonl` | 项目注册表位于 `~/.claude.json` 的 `projects` 字段；支持 `sync-plugins.cjs --target claude` |
| **Codex (OpenAI 26.12+)** | `~/.codex/AGENTS.md` | `~/.codex/hooks.json`（原生支持 `SessionStart` / `Stop`，不要覆盖 `config.toml` 的 `notify`） | `state_5.sqlite` (`threads.rollout_path`) 及 `~/.codex/sessions/`（JSONL） | 项目列表同步写入 `state_5.sqlite` 与 `.codex-global-state.*`；首次改 `hooks.json` 后需在 Codex 内信任一次 |
| **DeepSeek Harness** | `~/.dsh/AGENTS.md` | 无外部 Stop Hook 时由其他端 Hook 联动或执行 `sync-session.cjs --agent deepseekharness --all` | `~/.dsh/sessions/**/session.v4.jsonl.zstd`（Node v24 内置多帧 zstd 直解） | 项目列表同步写入 `~/.dsh/storages/workspace.json`；Skills 联接至 `~/.dsh/skills`，MCP 注入 `profiles/desktop/cordis.patch.yml` 托管区块 |
| **Cursor** | 用户设置 Rules / 项目 `.cursor/rules/*.mdc` | 新版支持 `.cursor/hooks.json`（若版本不支持则降级为 CLI 同步） | `%APPDATA%\Cursor\User\workspaceStorage\`（SQLite） | `sync-plugins.cjs --target cursor` 支持 Skill 联接与 `mcp.json` 同步；SQLite 读取需先复制只读副本 |
| **Gemini CLI** | `~/.gemini/GEMINI.md` | `~/.gemini/settings.json`（支持 hooks 时注册结束事件） | `~/.gemini/tmp/` 或对应会话日志目录 | **仅提供全局 Rule 规范，不接入 `sync-plugins.cjs` 自动同步**；与 Antigravity 共用 `~/.gemini`，严禁覆盖 `~/.gemini/config/` |
| **WorkBuddy / 其他自研 Agent** | 对应全局提示词或系统指令文件 | 若无 Hook，使用「全局 Rule + 定时/手动 `--all`」模式 | 先盘点 `~`、`%APPDATA%`、`%LOCALAPPDATA%` 查找 `.jsonl` / `.db` | **仅提供全局 Rule 规范，不接入 `sync-plugins.cjs` 自动同步**；遵循最小侵入原则 |

---

## Hook 配置参考片段

### 1. Antigravity（`~/.gemini/config/hooks.json`）
```json
{
  "antigravity-plugin-sync": {
    "enabled": true,
    "SessionStart": [
      {
        "type": "command",
        "command": "node \"<HUB_ROOT>\\Plugin\\_tools\\sync-plugins.cjs\" --target antigravity --hook",
        "timeout": 15
      }
    ]
  },
  "antigravity-project-sync": {
    "enabled": true,
    "SessionStart": [
      {
        "type": "command",
        "command": "node \"<HUB_ROOT>\\Project\\_tools\\sync-session.cjs\" --agent antigravity --prune-deleted --hook",
        "timeout": 15
      }
    ],
    "Stop": [
      {
        "type": "command",
        "command": "node \"<HUB_ROOT>\\Project\\_tools\\sync-session.cjs\" --agent antigravity",
        "timeout": 15
      }
    ]
  }
}
```

#### Antigravity 2.0 Windows 实战注意事项
1. **Windows 一级 NTFS Junction 会被跳过**：Antigravity 的 Go 语言服务（`os.ReadDir`）扫描 `~/.gemini/config/skills/` 和 `~/.gemini/config/plugins/` 时会跳过 Windows 目录联接（`mklink /J` / Symlink），表现为磁盘上有联接，但 `/` 菜单、「设置 → 技能与规则」和模型上下文里均查不到。
   - **Skills 正确接入方式**：使用官方全局清单 `~/.gemini/config/skills.json`（无 BOM UTF-8），声明 `{"entries":[{"path":"<HUB_ROOT>/Plugin/skill"}]}`，并清除 `skills/` 下指向公共库的旧 Junction。路径写 `D:/...` 或 `D:\\...`（**不要**加前导 `/` 如 `/D:/...`）。
   - **Plugins 正确接入方式**：使用「真实一级外壳目录 + 顶层文件同步 + 内部子目录联接 + `.sync-managed.json` 标记」（`syncShellPluginCollection`），并跳过含非 frontmatter `README.md` 的 Claude 专用 `agents/` 目录；也支持 `~/.gemini/config/plugins.json` 挂载外部插件目录。
2. **刷新与排查要点**：
   - 修改 `skills.json` 后可在输入框执行 `/skills reload` 刷新技能缓存，或新开会话生效；若桌面端「设置 → 插件 / 技能与规则」UI 缓存未立即更新，刷新界面或重启一次客户端即可显示。
   - 含 `disable-model-invocation: true` 的 Skill（如 `grill-me`、`grill-with-docs`）按设计仅支持 `/` 手动调用，不会出现在模型自动触发列表，不视为缺失。
   - 严禁手改 `~/.gemini/config/config.json`，插件启停/卸载一律通过 `[<name>](customization://<dir>)` 链接引导用户在 UI 中操作。
3. **`~/.gemini` 共用目录冲突提醒（Antigravity vs Gemini CLI）**：
   - Antigravity 2.0（`~/.gemini/antigravity/` 与 `~/.gemini/config/`）与 Google Gemini CLI（`~/.gemini/GEMINI.md`、`~/.gemini/settings.json`）共用顶层 `~/.gemini` 目录，但两者的技能清单、MCP 配置与 Hook 格式完全不同。
   - 若同时安装 Gemini CLI，仅维护 `~/.gemini/GEMINI.md` 全局规则即可，**切勿**把 Gemini CLI 的配置写入 `~/.gemini/config/`，也不要让两套工具同时改写同一份 MCP/Skill 清单文件。

### 2. Claude Code（`~/.claude/settings.json` 片段）
```json
{
  "hooks": {
    "SessionStart": [
      {
        "hooks": [
          {
            "type": "command",
            "command": "node \"<HUB_ROOT>\\Plugin\\_tools\\sync-plugins.cjs\" --target claude --hook"
          }
        ]
      }
    ],
    "Stop": [
      {
        "hooks": [
          {
            "type": "command",
            "command": "node \"<HUB_ROOT>\\Project\\_tools\\sync-session.cjs\" --agent claude"
          }
        ]
      }
    ]
  }
}
```

### 3. Codex（`~/.codex/hooks.json`，Windows 推荐同时写 `command` 与 `commandWindows`）
```json
{
  "hooks": {
    "SessionStart": [
      {
        "hooks": [
          {
            "type": "command",
            "command": "node \"<HUB_ROOT>\\Plugin\\_tools\\sync-plugins.cjs\" --target codex --hook",
            "commandWindows": "node \"<HUB_ROOT>\\Plugin\\_tools\\sync-plugins.cjs\" --target codex --hook",
            "timeout": 15
          }
        ]
      }
    ],
    "Stop": [
      {
        "hooks": [
          {
            "type": "command",
            "command": "node \"<HUB_ROOT>\\Project\\_tools\\sync-session.cjs\" --agent codex",
            "commandWindows": "node \"<HUB_ROOT>\\Project\\_tools\\sync-session.cjs\" --agent codex",
            "timeout": 15
          }
        ]
      }
    ]
  }
}
```

#### Codex 26.12+ 实战注意事项
1. **Hook 首次信任审批**：写入 `~/.codex/hooks.json` 后，Codex 默认标记为未信任并静默跳过（无报错日志）；需在 **设置 → Hooks**（或 `/hooks`）手动点一次「信任/启用」后才会在每轮对话结束自动触发。
2. **不要覆盖 `config.toml` 的 `notify`**：Codex Desktop 自带 `codex-computer-use.exe turn-ended` 占用 `notify`，统一改用独立的 `hooks.json`。
3. **重装后恢复历史项目到侧栏**：除了恢复 `state_5.sqlite`（`projects`、`project_roots`、`threads`、`thread_read_receipts`）与解压 `sessions\*.jsonl` 外，还需同步写入 `.codex-global-state.sqlite` 的 `local-projects`、`project-order`、`app-server-project-id-by-legacy-project-id-by-host`、`thread-project-assignments`、`unified-sidebar-project-order-v1`，并确保 `threads.cwd` 精确等于对应项目根目录（`\\?\D:\...`）。

### 4. 无 Hook 时的通用降级方案
当目标 Agent 不支持 `Stop` Hook 时：
1. 依然写入全局 Rule，规范 Agent 将产出写进 `output\`、临时文件写进 `temp\`；
2. 保留 `_tools\sync-session.cjs` 的 `--all` 批量同步模式；
3. 用户可在需要时手动执行 `node "<根目录>\_tools\sync-session.cjs" --all`，或配置系统定时任务（如 Windows 任务计划程序每小时静默执行一次）。
