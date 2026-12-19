# 安全与敏感信息说明

适用范围：`agent-hub` v3.5.0（Windows · Node.js 24）。

`agent-hub` 会接触本地 AI 客户端配置、MCP 清单、项目目录和会话日志。在公开提交问题或分享内容前，请先确认不包含任何个人隐私或凭据。

## 公开 Issue 请勿上传

- `Plugin\mcp\servers.json` 或任何 `.env` 文件；
- 客户端配置文件：`config.toml`、`.claude.json`、`cordis.patch.yml`、`mcp.json`、`hooks.json`；
- 完整会话日志与备份：`transcript*.jsonl`、`对话记录.md`、`.awo-history` 目录、`_archive\`、`awo` 锁文件与错误日志原文；
- 任何 API Key、OAuth Token、Cookie、私钥或带本机真实用户名的绝对路径（提交前请替换为 `<USER_HOME>`、`<HUB_ROOT>`、`<REDACTED>`）。

## 如何反馈问题与安全隐患

- **一般问题**：在 [GitHub Issues](https://github.com/QuietArc/agent-hub/issues) 提交时，仅附 Windows / Node.js / 目标客户端版本、复现步骤、问题现象以及脱敏后的日志片段。
- **疑似安全漏洞**：若涉及路径越界、敏感信息泄露或误删风险，请优先通过仓库 **Security → Report a vulnerability**（私密漏洞报告）提交，或在完全移除个人数据与凭据后再公开描述。

## 凭据管理与应急处理

- 公共 MCP 清单统一使用 `${env:VAR}` 引用环境变量，避免明文落盘；导出分享项目时先使用 `export-project.cjs` 生成隔离副本，交付前运行 `--scan-only` 复扫并人工抽检 `uploads/` 附件。
- 如不慎在公开 Issue、提交或截图中泄露了密钥，请**立即在对应服务商后台吊销并轮换密钥**，再删除或编辑已发布的内容。
