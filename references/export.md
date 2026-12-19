# 模块三细则：项目导出与脱敏移植规范（触发词：“导出项目”）

当用户对 Agent 说 **“导出项目”**（或“打包分享项目”、“把项目导出发给别人”）时，必须严格按「**脚本机械裁剪脱敏 + AI 代码语义改写 + 脚本零残留复扫**」三段式闭环生成导出副本，**严禁直接修改或破坏本机原项目文件**。

---

## 标准执行流程（4 步）

### 第 1 步：使用 `export-project.cjs` 生成隔离裁剪副本并执行首轮脱敏
优先调用已部署的统一导出脚本（本机路径：`<HUB_ROOT>\Project\_tools\export-project.cjs`，模板位于 [../templates/export-project.cjs](../templates/export-project.cjs)）：

```powershell
# 导出整个顶层共享项目（含项目根目录公共源码/协作文档 + 各端会话 context/ 与 output/）或单个会话目录到隔离副本
node "<HUB_ROOT>\Project\_tools\export-project.cjs" --source "<待导出项目或会话路径>" --dest "<导出目标路径>"
```

脚本自动完成以下机械动作：
1. **副本隔离与严格目录裁剪（共享项目公共成果 + 各会话 `context/` + `output/`）**：
   - 若用户未指定导出路径，默认输出至当前会话 `output\<项目名>_export_<YYYYMMDD>\`（绝不与源目录重合或位于源目录内部非 `output\` 路径造成递归）。
   - **保留**项目根目录下的公共源码/工程、`项目说明.md`、`协作日志.md`、`项目索引.json`，以及各会话下的 `context/` 与 `output/`；
   - **一律排除** `temp/`（`transcript_full.jsonl`、步骤/任务日志、临时草稿、编译缓存）、`_tools/`、`_archive/`，以及重型构建缓存/工具私有缓存（`node_modules/`、`.venv/`、`__pycache__/`、`build/`、`dist/`、`.git/`、`.Xil/`、`.workbuddy-ai/`、`.pptx-build-*`、`.aux/.log/.out/.toc` 等）。
2. **`context/` 元数据与文本自动清洗**：
   - 保留可读 `对话记录.md`、需求文档、参考资料与 `uploads/` 附件；默认剔除底层 `transcript.jsonl`（除非传入 `--keep-transcript`，保留时同样脱敏）；
   - 清洗 `元数据.json` 中的本机路径字段（移除 `sourceDir`、`sourceTranscriptPath`、`transcriptPath`、`artifactDirectoryPath`、`workspacePaths`、`rolloutPath` 等），仅保留项目名、会话标题、时间、轮数等中性信息；
   - 自动将文档与日志文本中的 `C:\Users\<用户名>` → `<USER_HOME>`、`<HUB_ROOT>\Project` → `<PROJECT_ROOT>`、`<HUB_ROOT>\Plugin` → `<PLUGIN_ROOT>`、`file:///C:/...` 本地链接及常见 Token/Bearer/API Key 替换为 `<REDACTED>`；若发现 `.env` 则转为占位符版 `.env.example`（不携带真实密钥）。
   - 输出首轮 **JSON 扫描报告**（列出 `uploads/` 需人工确认的图片/二进制附件，以及 `output/` 代码文件中仍存在的绝对路径位置，交由 AI 做语义改写）。

---

### 第 2 步：AI 对 `output/` 代码工程与脚本执行语义级可移植改写
根据第 1 步脚本报告出的 `codePathsToRewrite` 清单，逐个打开**导出副本**中的源码、脚本与工程配置，**按对应语言/工具规范等价改写（严禁对源码无脑正则硬替导致语法报错或逻辑损坏）**：
- **Python**：改用 `Path(__file__).resolve().parent` 或 `os.path.dirname(os.path.abspath(__file__))` 动态拼接项目内相对路径；
- **Node.js / TypeScript**：改用 `__dirname` / `import.meta.dirname` 配合 `path.resolve()` / `path.join()`；
- **PowerShell / Batch / Shell**：分别改用 `$PSScriptRoot`、`%~dp0`、`$(cd "$(dirname "$0")" && pwd)`；
- **Vivado Tcl / EDA 工程脚本**：改用 `[file dirname [file normalize [info script]]]` 动态定位工程与源码目录；
- **C/C++ / Keil / CMake / Makefile / HTML / Markdown**：改写为相对于工程文件或文档自身的相对路径（`./`、`../`）；
- **外部工具链或大型外部依赖路径**（如第三方 SDK、编译器、Vivado 安装目录、外部数据集）：改写为「优先读取环境变量（如 `process.env.XXX` / `os.environ.get(...)` / `$env:XXX`）+ 常见默认安装路径自动探测 + 缺失时输出清晰中文配置提示」。

---

### 第 3 步：补充 `README_导入说明.md` 与代码功能验证
1. 检查脚本在导出包根目录自动生成的 `README_导入说明.md` 草稿，补充本次项目的运行环境、依赖安装命令、所需环境变量说明，以及接收方在任意 AI 客户端接手的提示词示例（打开项目文件夹 → 新建会话让 AI 阅读 `<会话名>/context/对话记录.md` 与 `output/`）。
2. **语法与功能实测**：凡在导出副本中改写过路径的代码或脚本，必须针对导出副本执行语法检查（如 `node --check`、`python -m py_compile`、PowerShell AST 解析）或最小运行测试，确保功能 100% 完整可用。

---

### 第 4 步：执行 `--scan-only` 零残留兜底复扫（交付前必检）
```powershell
node "<HUB_ROOT>\Project\_tools\export-project.cjs" --scan-only --dest "<导出目标路径>"
```
- 确认扫描报告中本机用户名、原盘符工作区前缀、常见密钥格式 **0 残留**（`residualCount === 0`）；
- 若用户要求压缩包，将验证通过的导出目录打包为 `.zip`；
- 在交付汇报中明确列出导出路径、改写过的代码文件、语法实测结果，以及需要用户人工抽检的 `uploads/` 截图或二进制附件（如有）。
