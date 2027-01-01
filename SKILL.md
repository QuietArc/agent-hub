---
name: agent-hub
description: 管理本机多 AI 共享工作区。用于会话归档与命名、本地历史搜索、项目跨端注册与交接、资产清单、版本恢复及批次回滚、回收恢复、历史链接迁移修复、公共 Skill / MCP / 插件同步和项目脱敏导出。普通项目开发遵守全局规则即可。
---

# Agent Hub · 智能体中枢 v3.5.5

先读 [安装说明](README.md)，将文档中 <HUB_ROOT> 替换为安装根目录（默认为用户主目录下的 AgentHub）。未配置 Hook 时仅手动运行，默认不启动额外后台维护进程。先确定客户端、项目及操作范围，只读对应细则。日常使用已有命令，排障或改动实现时才读相关源码。项目工具在 `<HUB_ROOT>\Project\_tools`，插件工具在 `<HUB_ROOT>\Plugin\_tools`。以运行目录中的 `awo-config.json` 与 `enabledAgents` 为准。

启用 Hook 后，日常维护由会话结束事件静默触发。默认不询问、不播报正常结果。只在有覆盖风险、归属冲突、回滚失败或重大不可逆操作需要决策时提醒，说明影响范围与保留的副本。一般异常先保留现场，自动任务不得强制接管同名实体或联网更新。

## 按任务选择

| 任务 | 必读文档 | 操作入口 |
|---|---|---|
| 搜索历史、资产版本、自动维护与批次回滚 | [自动维护](references/automation.md) | `awo.cjs --search "关键词"`、`--assets`、`--history` |
| 统一体检、交接变化 | [维护流程](references/maintenance.md)、[项目协作](references/multi-agent-collab.md) | `awo.cjs --doctor` 或 `--changes "项目名"` |
| 会话回收站与恢复 | [恢复细则](references/recovery.md) | `sync-session.cjs --agent <端> --bin` |
| 会话归档、短标题、映射、单条/全量补同步、存储报告 | [会话同步](references/session-sync.md) | `sync-session.cjs --agent <端>`，`--sync-id <ID>`，统计用 `--report` |
| 接入客户端、配置 Hook、解析日志 | [客户端适配](references/agent-adapters.md)、[会话同步](references/session-sync.md) | 先核对真实样本，再以 `--self-test` 验证 |
| 项目双向注册、任务分工与跨端交接 | [项目协作](references/multi-agent-collab.md) | `sync-projects.cjs --status` |
| 项目消失、待复核、显式归档、归档恢复与旧联接清理 | [项目恢复](references/recovery.md) | `--archive-project` / `--restore-project` 先预览 |
| 公共 Skill、MCP、插件安装、卸载与体检 | [插件管理](references/plugin-hub.md) | `sync-plugins.cjs --target enabled --dry-run` 或 `--doctor` |
| 导出项目、打包分享、脱敏复扫 | [项目导出](references/export.md) | `export-project.cjs`，交付前 `--scan-only` |
| 旧目录迁移、Junction、历史链接与回滚 | [迁移与修复](references/migration.md) | `migrate-v2-to-v3.cjs --doctor` |
| 更新全局规则、修改脚本、回归与部署 | [维护流程](references/maintenance.md)、[规则模板](templates/workspace-rule.md) | `node scripts/build.cjs --check` |

## 操作约束

- 有项目共用顶层目录，散聊按客户端分桶。用会话 ID 复用映射，改名只改显示标题。公共源码原位维护，单次产出进会话 output。不得改写原始对话。
- 共享项目任一已注册端移除后，同端间隔至少 60 秒两次可靠确认才全局归档。单会话仅按本端归属处理。两类正常删除归档均保留 7 天，重复目录只补缺并保留冲突副本。恢复、迁移先预览，确认后执行。
- 禁止直接删除用户目录、覆盖同名实体或递归穿过联接。部署前备份，破坏性验证仅限隔离环境。不得锁住运行中的主 SQLite 库、手改 `~/.gemini/config/config.json` 或动客户端专有项（含 Codex .system 和 node_repl）。
- MCP 密钥仅用环境变量引用。导出只操作副本，清除隐私残留并验证可移植性。报告区分实测结果和未验证范围。

