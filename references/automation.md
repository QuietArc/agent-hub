# 按需维护与查询

默认只运行会话、项目和公共资产同步。会话结束后不再额外启动维护进程，不重建全局搜索索引、不扫描项目源码、不自动创建版本快照、不检查旧档或运行综合体检。项目注册、移除重试、7 天回收站和项目内会话索引仍按原有触发点执行。旧快照及交接记录保留。

以下命令在 Project 下的 _tools 目录运行。插件批次命令使用 Plugin 下的 _tools。

- `node awo.cjs --doctor` 只读体检。返回的 `backgroundMaintenance` 表示是否启用了额外后台任务。
- `node awo.cjs --capture "项目名"` 保存手动交接基准，`--changes "项目名"` 对比。检测变化时才读取工程与关联源码。
- `node awo.cjs --snapshot-skills` 单独保存公共 Skill 版本，相同内容不重复备份。仅查询清单用 `--assets`。
- `node awo.cjs --maintain "项目名"` 主动执行一次完整维护，刷新全局路径索引、交接摘要、版本快照和体检，并为符合条件的旧档生成保护副本。省略项目名可跳过交接摘要。此命令不会打开后台维护开关。
- 需要恢复旧模式时，在运行配置 `awo-config.json` 顶层设置 `"backgroundMaintenance": true`，设为 false 或省略即可关闭。仅布尔值 true 生效。启用后，每次主会话成功同步会另起短时进程，刷新全局路径索引和当前项目的独立交接摘要。公共 Skill 每小时检查一次，体检和旧档按天检查，均在下一次有活动时触发，无常驻进程。maintenance 下的 last-run.json、health.json、legacy.json 和 skills-lock.json 保留上次执行结果。
- 普通问题保留原件、记录结果，后续维护再试。遇到不可安全回滚的批次、拟覆盖用户修改、需决定实际归属等重大事项才提示。体检查看 issues 和 warnings。静默 Hook 不弹窗，下一次调用管理功能时核对异常。
- `node awo.cjs --search "关键词"` 按最近更新时间查询各端现存会话标题、项目名和 context 下的对话记录.md，返回片段和成果目录。即时检查路径，排除回收站和联接。索引不保存正文。敏感行按常见字段隐藏，结果仅供本机使用，分享前复核。
- `node awo.cjs --last-changes "项目名"` 显示最近一次检测到的变化。手工 --capture、--changes 不会被自动基准覆盖。related-sources.json 按项目名、别名、绝对目录配置，例如 `{"示例项目":{"lib":"<外部源码绝对路径>"}}`。按需登记附加源码。禁止登记整个用户目录、归档或密钥目录。
- `node awo.cjs --assets` 列出公共 Skill、插件和 MCP 的托管情况、联接异常和重复内容。配合 --doctor 查看依赖与配置冲突。首次保存快照时锁定 SHA-256，之后保留各次不同内容的压缩副本和首次发现时间。modified 表示相对首次记录有变化。仅有可读 Git 元数据才记录提交与可识别的 GitHub 来源，未知来源标记 local。跳过联接、依赖缓存、.env、私钥等文件。记录范围不等同于完整仓库备份。
- `node awo.cjs --versions "技能目录名"` 查看记录。用 `node awo.cjs --restore-version "技能目录名" "完整摘要"` 校验预览，追加 --apply 后在用户目录 .awo-versions 还原独立副本。禁止自动覆盖公共源码。快照只保存在本机，不自动上传或删除。
- `node awo.cjs --history` 汇总升级后的归档、恢复、迁移和插件批次。插件工具在 Plugin 下的 _tools。用 `node sync-plugins.cjs --rollback "批次号"` 预览，追加 --apply 执行。逐端检查清单、目标、MCP 后再备份和提交。冲突跳过该端，写入失败尝试自动撤销。已变更的批次不会强行还原。回滚本身留有反向批次，后续常规同步仍按公共源分发。pending 或 needs-review 需要核对现场。回滚范围为受管文件及本端托管记录，额外的备份、缓存和归档保留。
- 批次副本保存在用户目录 .awo-history，可能包含原始客户端配置，按敏感备份保护，禁止分享。历史查询只输出摘要。--adopt 仅限确认同名实体可备份替换后的手工使用。
- 旧三级目录仅在归属明确、项目仍存在、无会话冲突和联接时生成可恢复副本。原件和新版迁移副本均不按七天自动删除。用 `node sync-session.cjs --agent codex --migrate-legacy "旧归档名"` 查看阻塞原因，追加 --apply 可单独迁移。用 --bin 查看新名称，再按[恢复细则](recovery.md)处理。不会自动将历史会话恢复进活跃项目。

