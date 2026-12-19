# 迁移、历史链接与回滚

## 迁移项目时保留历史文件链接

- 将客户端目录下的项目上移至共享根目录时，使用 [迁移模板](../templates/migrate-v2-to-v3.cjs)。对每个已迁移项目保留原路径的 Junction，指向顶层同名真实目录。新回复、会话映射和索引只用新路径。普通同步、导出、归档和清理不遍历联接。不要改写客户端原始对话。
- 对已迁移的项目，先核对迁移记录、项目索引及历史链接。逐个运行下列命令预览，确认对应关系后追加 --apply。支持 codex、antigravity、workbuddy 三种旧布局。严禁为了补链接重跑全量迁移。自定义根目录用 AWO_PROJECT_ROOT。
```powershell
node "<HUB_ROOT>\Project\_tools\migrate-v2-to-v3.cjs" --repair-link codex "DemoProject"
```
- 检查全量迁移返回的 linkResults。created 表示已建立，existing 表示已一致，conflict 或 error 表示需检查旧目录占用、权限或路径异常。跳过冲突，禁止覆盖实体目录、错误联接及已删除会话。项目归档前核验旧入口的类型和目标，避免旧入口在项目名复用时误指。
- 按历史链接解码 %20、中文和 file URI，核对新旧文件的真实路径、可读性。缺件按会话 ID、完成记录和内容核实来源，确认后仅补缺并比对哈希。禁止仅凭同名替换、自动恢复已删除会话或将旧工具目录映射到新配置。记录未解决项。对旧版回滚脚本，先核实并解除本次新增的联接，避免把项目移入自身。

## 项目内部联接迁移与日常体检

日常排障、迁移前后和回滚后运行下列只读命令。插件体检仍使用 sync-plugins.cjs，两个命令分开运行。

```powershell
node "<HUB_ROOT>\Project\_tools\migrate-v2-to-v3.cjs" --doctor
```

- 体检默认扫描共享项目和客户端目录，跳过根目录及客户端下的工具、归档和存储目录。记录联接本身，验证实际目标和可读性，不沿联接递归。检查 issues 和 errors，返回码 2 表示存在异常。缺少的联接需与迁移前清单比对，单独体检无法推断已经删除的入口。
- 全量迁移前先用 --dry-run 查看 internalLinks。仅对原本可读、命中本次移动规则且目标未经过其他联接的 Windows Junction 自动重定向。外部目标、已失效联接和符号链接只检查。发现联接路径冲突或扫描不完整时，先核对来源再迁移，禁止覆盖同名目录。
- 全量 --apply 在 _tools\_backup\v3_migration_<时间戳> 下写入 links-before.json 和 links-after.json。核对 linkAudit 内的 linkChanges、missing、mismatched、issues 和 errors，检查更新前后目标的卷和文件标识是否一致。异常退出不等于已自动回滚，禁止盲目重跑。
- 回滚前退出有关客户端，核实本次备份及新增内容。仅使用同批次 rollback-v3-to-v2.ps1，先校验改过的联接并恢复原指向，再回移可逆的项目及独立迁移的旧归档。合并到已有目录的数据和锁定残留需人工核对。回滚后运行体检并对照迁移前清单。旧批次脚本不会自动获得新功能。
