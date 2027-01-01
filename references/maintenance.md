# 工具维护与部署

## 修改位置

- 在 Skill 根目录运行下面的命令。使用 Node 内置模块，不依赖包管理器。三个同步工具以 scripts/modules 中的同名源码为准，公共文件操作、锁、路径和别名在 scripts/core/common.cjs。项目注册与撤销按客户端放在 scripts/adapters。会话解析与插件配置转换仍各自保留。适配新客户端时同时检查这三条路径。
- `node scripts/build.cjs` 只生成 templates 下的三个 sync-*-template.cjs，不直接部署。不要单独改生成文件。构建器只内联 core 和 adapters 的静态 CommonJS 引用，保持三个入口均可独立复制。迁移及导出工具仍直接维护模板原文件。
- 先运行 `node scripts/build.cjs --check` 检查源码与模板一致，再运行 `node tests/public.cjs`、`node tests/regression.cjs`、`node tests/safety.cjs`、`node tests/automation.cjs`、`node tests/project-lifecycle.cjs` 和 `node tests/protections.cjs`。测试覆盖模拟客户端、归档恢复、Hook 与配置预览，在隔离目录记录结果，不改真实配置。其他破坏性测试也必须隔离。
- 按需更新 [规则模板](../templates/workspace-rule.md)，替换 <HUB_ROOT> 为安装根目录，并替换 AGENT_NAME、AGENT_KEY 和 ROOT_DIR 占位符。Antigravity 保留 always_on 头，Codex 和 Claude 去掉该头。只替换工作区规则段，保留用户自定义规范。
- 改动多文件按用户约定先确认。检查线上差异，先备份，禁止覆盖未合并的本机变更。部署时去除文件名中的 -template，session、projects 放 Project 下的 _tools，plugins 放 Plugin 下的 _tools。自动维护配置及本机备份位置见[自动维护](automation.md)。独立模板 templates/awo.cjs 直接复制到 Project 下的 _tools。配置合并保留自定义值。勿更改 Hook 路径。
- 部署后在 Project 下的 _tools 运行 `node awo.cjs --doctor`，只读汇总项目、会话、联接、插件、锁与备份。退出码 2 表示存在异常，另查 warnings 和各分项。检查版本、文件摘要、会话 --self-test、项目 --status、插件 --doctor 和 --dry-run。逐端核实实际可用性，未实测项目要明确记录。回滚先暂停相关操作并检查备份后是否有新改动，再按同一批次恢复脚本和规则。代码回滚不还原用户数据。

## 本机布局
```text
<HUB_ROOT>\
├── Project\                            # 【项目与会话总根目录】
│   ├── _tools\                         # sync-session.cjs、sync-projects.cjs、export-project.cjs、awo-config.json、project-registry.json
│   ├── _archive\                       # deleted-projects\（整项目删除保留7天）+ deleted\<agent>\（单会话删除保留7天）+ dup\
│   ├── <共享项目名>\                    # 【有项目】放顶层，由启用的适配器注册
│   │   ├── 项目说明.md & 协作日志.md     # 跨 Agent 目标分工约定与追加式交接记录（Agent 维护）
│   │   ├── 项目索引.json                # 各端会话、产出文件与时间的自动汇总索引（脚本维护）
│   │   ├── <项目公共源码 / 工程文件>     # 持续迭代的公共成果直接放项目根目录，多 AI 原位协同修改
│   │   └── <会话名>\                    # 纯标题（不加客户端前缀） -> {context, output, temp}
│   ├── Antigravity\<会话名>\            # 【无项目散聊】Antigravity 未打开项目时的会话
│   ├── Codex\<会话名>\                  # 【无项目散聊】Codex 未打开项目时的会话
│   ├── Claude Code\<会话名>\            # 【无项目散聊】Claude Code 未打开项目时的会话
│   └── DeepSeek Harness\<会话名>\       # 【无项目散聊】DeepSeek Harness 未打开项目时的会话
└── Plugin\                             # 【跨 Agent 公共资产唯一真源】
    ├── skill\  |  plugin\  |  mcp\     # 公共 Skill、跨平台插件、servers.json（密钥用 ${env:VAR} 占位）
    └── _tools\ | _backup\  | _archive\ # sync-plugins.cjs（默认 --target enabled 同步指定名单）
```
