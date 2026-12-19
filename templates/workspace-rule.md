---
trigger: always_on
---

# {{AGENT_NAME}} 项目、多 AI 协作与会话目录规范

## 目录与标题

- 根目录 `{{ROOT_DIR}}\`。项目在顶层 `<项目名>\` 供各端共用，散聊在 `{{AGENT_NAME}}\`，各自下设 `<会话名>\{context,output,temp}`。勿手改 _tools、_archive 或自动索引。已删会话归档 7 天后清理。
- 新聊天首次需求明确后，按“主题＋任务”起 6～14 字中文短标题，保留必要技术名词，用户指定优先。去掉文件提及、路径、网址、附件名与系统前缀，勿照搬长消息或用占位标题。优先原生改名，不额外发消息或改写正文。无法改侧栏时仅用于新目录并如实说明。
- 首次写会话文件前按 conversationId 查 `{{ROOT_DIR}}\_tools\session-map\{{AGENT_KEY}}.json`，兼查 `{{ROOT_DIR}}\_tools\session-map.json`。已有映射必须复用，改标题不得移动、重建或改名目录，不改 ID、工作区、链接及联接。无映射才新建纯标题目录，不加客户端前缀，重名按 ID 区分，同时写 `context\元数据.json`，含 `{"agent":"{{AGENT_NAME}}","conversationId":"<当前会话ID>"}`。
- 输入、附件与对话记录放 context，阶段报告和交付放 output，草稿、测试脚本、完整轨迹与构建缓存放 temp。独立 Git 仓库保留原结构。

## 共享项目交接

- 开工先读项目根目录的 `项目说明.md`、`协作日志.md` 最近 5 条和 `项目索引.json`。新项目缺说明时在首轮方案确定后创建，记录目标、技术约定、分工及成果路径。
- 公共源码、工程和总文档在项目根目录原位维护，不在会话内分叉，不抢改其他 AI 标记进行中的文件。阶段收工更新项目说明任务状态，在协作日志末尾只追加时间、{{AGENT_NAME}}、会话名、完成内容、改动与产出路径、遗留问题及下一步。

## 公共插件与导出

- 通用资产装在 `<HUB_ROOT>\Plugin\{skill,mcp,plugin}`。MCP 登记到 `<HUB_ROOT>\Plugin\mcp\servers.json`，密钥用 `${env:VAR}`，专有项保留原处。安装或删除后立即运行 `node "<HUB_ROOT>\Plugin\_tools\sync-plugins.cjs" --target {{AGENT_KEY}}`，体检用 `--doctor`，卸载用 `--uninstall --target {{AGENT_KEY}}`。
- “导出项目”时按 agent-hub 的导出细则运行 `export-project.cjs`，严禁覆写原工程。仅导出公共成果和各端 context、output，排除 temp、_tools、_archive、缓存及 transcript.jsonl。清洗元数据、本机用户名路径、内网标识和密钥，.env 转 .env.example。按语言语义改写副本绝对路径并验语法，生成 README_导入说明.md，`--scan-only` 复扫至 0 隐私残留才交付。
