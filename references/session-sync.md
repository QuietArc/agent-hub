# 模块一细则：项目与会话目录归档管理（Session Sync）

当用户需要为某个 AI Agent 配置统一的 `<根目录>\<项目名>\<会话名>\{context, output, temp}` 目录体系、部署 `Stop` Hook 自动同步脚本或排查会话同步状态时，严格执行本细则。

---

## 项目索引

日常同步检查当前项目各会话的元数据，更新当前会话及变化目录的成果清单。索引中的 outputDirs 记录成果子目录，便于检查嵌套目录的变更。缺少缓存或索引损坏时重新扫描。手动复制文件并保留目录时间后，可在 Project 下的 _tools 目录执行 `node sync-session.cjs --refresh-index "项目绝对路径"` 全量重建。历史搜索直接读取现有会话，不依赖额外后台维护。

## 标准执行流程（5 步）

### 第 1 步：只读盘点（先摸清现状，不改动任何文件）
1. 检查当前 Agent 在系统盘（如 `~/.gemini`、`~/.claude`、`~/.codex`、`%APPDATA%` 等）存放了哪些目录及体积。
2. 检查目标数据盘（本机固定统一根目录为 `<HUB_ROOT>\Project\`）的现有目录结构：有项目的顶层共享项目 `<HUB_ROOT>\Project\<项目名>\` 与无项目客户端散聊桶 `<HUB_ROOT>\Project\<客户端名>\`。
3. 向用户明确区分两类目录：
   - **必须保留原路径**：守护进程、运行时锁、配置入口（Rule/Hook/MCP）、客户端强依赖的底层会话索引数据库（如 `conversation_summaries.db`、`state_5.sqlite`）。
   - **可同步或可归档**：项目工作区文件、会话对话记录、完整轨迹、产出物、临时文件。

### 第 2 步：与用户确认方案（先定方案，再动手）
向用户确认以下 3 项后再写入文件：
1. **同步策略**：
   - **方案一（默认推荐）**：保留系统盘原件不动，通过 **全局 Rule + 结束 Hook** 每轮增量同步到数据盘（静默运行，无额外常驻进程）。
   - **方案二**：仅通过目录联接（Windows `mklink /J` / Unix `ln -s`）将底层物理目录迁到数据盘省空间（不按项目名拆分）。
   - **方案三**：方案一 + 方案二组合（彻底不占系统盘 + 业务目录按项目整齐归档）。
2. **统一根目录路径**：`<HUB_ROOT>\Project\`（有项目放顶层 `<项目名>\`，无项目放 `<客户端名>\`）。
3. **旧数据处置**：是否补同步历史会话；凡涉及旧目录或重复目录处置，一律移入 `_archive\` 归档保留，禁止未经确认直接物理删除。

### 第 3 步：适配当前 Agent
对照 [agent-adapters.md](./agent-adapters.md)，确认当前 Agent 的：
- 全局 Rule 路径与生效方式；
- 生命周期 Hook（优先 `Stop` / 回合结束事件）配置文件路径与输入/输出协议；
- 原始会话日志（transcript / session jsonl / sqlite 等）的实际存放路径与 JSON 字段结构（**必须实读 1 份真实日志样本，禁止猜测字段名**）；
- 若当前 Agent 暂不支持 Hook（如 WorkBuddy 或部分仅提供全局 Rule 的客户端），采用「全局 Rule + 手动/定时执行 `sync-session.cjs --all`」。

### 第 4 步：落地配置与同步脚本（v3.0 统一安全引擎）
1. **生成全局 Rule**：基于 [../templates/workspace-rule.md](../templates/workspace-rule.md) 替换 `{{AGENT_NAME}}`、`{{ROOT_DIR}}`（`<HUB_ROOT>\Project`）与 `{{AGENT_KEY}}`，写入当前 Agent 的全局规则目录。
   - **格式注意**：模板顶部的 `--- trigger: always_on ---` 为 Antigravity 专用 frontmatter；写入 Codex（`AGENTS.md`）、Claude Code（`CLAUDE.md`）或 Cursor 等其他 Agent 时必须去掉该头部。
   - **防会话分裂约定**：规则要求 Agent 首次写入文件前先查 `<HUB_ROOT>\Project\_tools\session-map\<agentKey>.json` 中当前 `conversationId` 是否已有映射目录（归属及 ID 相符时复用，失效时先核对，无映射才新建纯标题会话并写入 `context\元数据.json`）。
2. **部署统一同步脚本**：先将线上旧版备份到 `<HUB_ROOT>\Project\_tools\_backup\<时间戳>\`，再将 [../templates/awo-config.json](../templates/awo-config.json) 与 [../templates/sync-session-template.cjs](../templates/sync-session-template.cjs) 部署到 `<HUB_ROOT>\Project\_tools\`（各端 Hook 通过 `--agent <agentKey>` 调用同一套引擎）。v3.0 脚本内置以下机制：
   - **有项目共享 / 无项目分桶路由**：打开 `<HUB_ROOT>\Project\<共享项目名>` 时自动归入顶层共享项目并刷新根目录 `项目索引.json` 与 `协作日志.md` 表头；未打开项目时自动归入 `<HUB_ROOT>\Project\<客户端名>\`。
   - **原子写入与损坏保护**：`session-map\<agentKey>.json` 采用 `.tmp` 写入后原子 `rename`，每次写前保存合法快照 `.bak`；主文件损坏时自动从 `.bak` 恢复，若均损坏则中止写回并记日志，**绝不用 `{}` 清空历史映射**。
   - **跨进程互斥锁**：通过 `session-sync.lock`（超时 10s 且确认持有进程退出才回收，释放前核对所有权，锁损坏需人工核查，等待总预算 ≤ 6s）保护多端并发 Stop Hook。`SessionStart` 巡检及连带项目同步遇锁超时静默退让，而 `Stop` 主归档若超时仍写入 `sync-error.log` 留痕。
   - **安全合并重复目录**　只合并同端同 ID 的目录。不同端同 ID 使用独立目录。散聊与顶层项目重名时，只有精确指向该项目的旧联接才按项目处理。映射目录优先，仅复制缺失文件。同名文件按 SHA-256 比较，内容冲突时保留主文件，记录 conflicts 和归档路径；合并后副本移入 `_archive\dup\<时间戳>_dup_<原目录名>\` 并写入 `sync-merge.log`，绝不直接 `rmSync` 删除。
   - **O(1) 快速命中与日志轮转**：`session-map\<agentKey>.json` 命中且核实路径、客户端与 ID 时直接复用，无需为定位会话扫描其他项目；`sync-error.log` 超过 1MB 自动轮转保留最近 3 份。
   - **智能纯标题命名（仅新建会话）**：优先读取 Agent 会话标题（如 Antigravity `conversation_summaries.db`、Codex 优先 `session_index.jsonl` 的最新 `thread_name` 再回退 `state_5.sqlite`），无标题时清洗 `# Files mentioned by the user: ... ## My request:`、`@[...]`、绝对路径、URL、`【...】`/`<...>` 注入前缀，不加客户端前缀；同名自动追加尾缀避让源码目录与其他 AI 会话。
   - **单文件容错与 `scratch/` 过滤**：`temp\{steps,tasks,scratch}` 同步对单文件 `EBUSY/EPERM/ENOENT` 容错跳过，不中断核心对话归档；`scratch\` 自动跳过 `.venv`、`node_modules`、`.zip` 等压缩安装包及 >20MB 临时大文件。
   - **子代理过滤与 `cwd` 归类**：`--all` 自动跳过子代理 / 浏览器子会话，并从 JSONL 内嵌 `cwd` 归入对应项目。
   - **会话归档**　Stop、--all 和启动清理仅检查当前端。同端至少间隔 60 秒复核，初次接入、整项目恢复、换库及批量缺失先保护。详见[恢复细则](recovery.md)。
3. **注册 Hook**：按 [agent-adapters.md](./agent-adapters.md) 在当前 Agent 的 Hook 配置中注册 `--agent <key>` 同步命令（超时建议 15 秒）。

### 第 5 步：实测验证与交付
1. **隔离自检与模拟验证**：
   - 运行 `node "<HUB_ROOT>\Project\_tools\sync-session.cjs" --self-test` 校验各端日志解析器、v3 路由分流器与命名清洗器；
   - 构造真实会话的 stdin JSON 喂给脚本，确认 stdout 为 `{}`、退出码 `0`、`_tools\sync-error.log` 无新增错误（验证 JSON 时一律用 `node` 解析，不用 Windows PowerShell 5.1 的 `ConvertFrom-Json` 以免中文乱码误判）。
   - **严禁直接改坏线上状态文件做破坏性测试**——所有损坏/并发/合并测试必须通过环境变量 `AWO_PROJECT_ROOT` 指向临时目录进行。
2. **历史归档与存储报告**：
   - 补同步历史：`node "<HUB_ROOT>\Project\_tools\sync-session.cjs" --agent <key> --all`（单条精准补归档用 `node "<HUB_ROOT>\Project\_tools\sync-session.cjs" --agent <key> --sync-id "<会话ID>"`）；
   - 只读体积统计：`node "<HUB_ROOT>\Project\_tools\sync-session.cjs" --report`（统计各共享项目、客户端散聊桶体积与 `temp\` 大文件，不删除任何文件）。
3. **客户端真实对话闭环验证（不可省略）**：引导用户在客户端发送一条真实消息，实查工作区目录由 Hook 自动更新，才算闭环完成，并在汇报中附上备份回滚命令。

## 记录完整性

- 归属或日志 ID 冲突、原始日志空白、不完整、内容缩短或轮数倒退时保留旧记录。批量同步的 protectedSessions 列出受保护项。已有旧映射缺归属信息时先核实，勿猜测覆盖。
- Codex 日常仅更新 context/transcript.jsonl。临时全量副本在 Project 下的 _tools 执行 `node sync-session.cjs --agent codex --full-transcript "会话ID"` 按需生成。旧 temp 副本不再自动更新。内容不同时生成带摘要的副本并返回路径，原文件保留。反重力的独立完整轨迹继续同步。
- 综合体检中的 incompleteTranscripts 只统计 Codex 有效目录内缺少非空原始副本（兼容 `transcript.jsonl`、`原始记录.jsonl(.zst/.gz)` 与 `对话与上下文.jsonl.zst`）的数量。记录缺失、归属冲突仍单列。recordedLogs 显示历史错误日志时间，当前故障见 issues。

## 会话短标题

部署或更新全局规则时，合并 [工作区规则模板](../templates/workspace-rule.md) 的「目录与标题」段落。新聊天按实际内容概括，通常 6～14 字。优先调用客户端原生改名功能，只改显示标题。按会话 ID 保留已有目录和映射，禁止因标题变化移动文件。批量改名前备份标题，改后核对 ID、目录、历史链接及会话可读性。
