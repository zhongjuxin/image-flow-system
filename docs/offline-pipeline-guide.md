# 离线持久化、审核与导出指南

## 能力和边界

这是一套无网络的技术验收工具，不是图生图 API 适配器。SQLite 用于当前单机模拟，尚未替代实施规划中的 PostgreSQL 业务台账。n8n 模板仍仅做预检，本工具不经 n8n 执行。

- 模拟上游 job ID 必须以 `mock-` 开头。
- 所有记录保留 `simulation_only`；导出永久标记 `training_eligible: false`。
- 模拟结果是脚本绘制的几何图片，不保证、也不尝试满足任务指令。
- 请求数和候选数有事务内预留；实际费用与币种未知并留空，没有精确费用封顶。
- 本地操作者名字只是审计标记，不是经过身份验证的用户；不能把此命令行入口暴露为团队审核服务。

## 一条命令演示

```bash
node scripts/offline.mjs demo
```

输出包含运行 ID、台账目录和导出目录。默认每次新建独立目录，演示如下技术路径：

1. 登记三条任务、创建生成前待批准尝试。
2. 使用明确标识为自动化模拟的操作者批准；分别模拟正常、下载失败、提交响应丢失。
3. 关闭数据库并重新打开，恢复已生成但未保存的图片，不重新预留生成请求。
4. 用自动化模拟审核决定通过一个结果、淘汰一个结果。第三条保持 unknown。
5. 导出一个通过项并读回校验。自动化决定不是人工图像质量验收。

相同 demo ID 已执行过时拒绝重新跑，避免把演示重入变成重复生成。查看既有运行用 `status`，恢复用 `resume`。

## 分步操作

以下 `<...>` 是需替换的标识，不要原样输入尖括号。

```bash
node scripts/offline.mjs init pilot-local-001
node scripts/offline.mjs status pilot-local-001
node scripts/offline.mjs approve pilot-local-001 <attempt_id> <operator>
node scripts/offline.mjs simulate pilot-local-001 <task_id> normal
node scripts/offline.mjs status pilot-local-001
node scripts/offline.mjs review pilot-local-001 <artifact_id> approve <reviewer> "技术夹具已核对，不代表生成质量验收"
node scripts/offline.mjs export pilot-local-001
```

`init` 读取固定的 `examples/tasks.jsonl`，不接受任意供应商地址或私有图片输入。相同输入重复登记不新增任务，指令、原图或预算被修改时拒绝覆盖历史。更换配置后不得往旧批次创建新尝试，应建立新运行并重新验收。

`review` 决定支持 `approve`、`reject`、`redo`。重新提交完全相同的决定不会新增审核，冲突决定被拒绝。审核凭据在本地进程内生成并消耗，不打印原始凭据，也不进入台账快照；数据库只保存摘要。

`redo` 审核不会自动发起新生成。确需验证重做时执行：

```bash
node scripts/offline.mjs redo pilot-local-001 <task_id> "新的模拟指令"
```

它创建新 attempt，保留旧指令、图片和审核。新尝试仍需批准，仍占用最多 3 次请求、3 个候选和每任务最多 2 个尝试的限制。unknown 不允许直接重做或重提。

## 故障恢复

模拟情形：

- `normal`：模拟提交成功、生成完成并保存。
- `download-failed`：模拟生成已完成但未保存；`resume` 只保存结果。
- `response-lost`：进入 unknown，禁止自动重提。
- `async-pending`：模拟运行中；`resume` 将其模拟为完成并保存，不实际轮询网络。

```bash
node scripts/offline.mjs resume pilot-local-001
```

恢复计划区分等待批准、尚未提交、查询、保存、人工核实和待审核。`resume` 仅执行模拟查询/保存，不自动批准，不重发 queued 或 unknown。

数据库写入使用 SQLite `BEGIN IMMEDIATE` 事务和唯一约束。已预留但仍 unknown 的提交继续占用数量预算。图片保存使用独占创建；已有相同内容可用于恢复，不同内容拒绝覆盖。数据库提交与文件写入不是单个原子事务，故图片先落盘、台账后登记；中断后再次恢复会校验已有文件。

## 导出包

每次创建唯一的 `exports/<export_id>/`：

- `manifest.jsonl`：只有通过项，保留任务、尝试、原图、结果、审核和版本关联。
- `manifest.csv`：相同字段，危险公式前缀加单引号。JSONL 保留原始指令。
- `images/`：每条记录的原图和模拟结果，文件名使用内部标识。
- `summary.json`：数量及模拟/不可训练标记。
- `COMPLETE.json`：最后写入，包含 JSONL 和 CSV 哈希。

导出前重新检查文件、格式和哈希；完成后重新读取 JSONL、CSV、图片和划分关联。缺少 COMPLETE 的目录视为未完成，不接受为有效包。摘要用于检测意外损坏，不是数字签名，无法防止有文件写权限的人同时篡改内容与摘要。

导出过程拒绝覆盖已有目录。SQLite 的导出记录与文件系统之间没有跨资源事务，极端中断可能留下未完成目录或仅有台账记录；这些内容必须保持不可用并人工核实，不能把目录存在当作成功。当前未实现故障导出的自动清理或事务恢复。

## 保留与清理

运行数据放在 `runtime-data/simulation/`，测试数据库放在 `runtime-data/test-artifacts/`，均被 `.gitignore` 排除。测试不会自动删除生成文件。交付样例单独保留；其余测试中间数据在清理清单中列出，经确认后再删除。
