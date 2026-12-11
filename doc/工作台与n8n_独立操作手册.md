# 工作台与 n8n 独立操作手册

适用：本机 Node.js 24、SQLite、固定 n8n 2.44.7。工作台使用五个分区，不再在一页混排收费按钮、模拟按钮和人审。P5 的图片与人工决定原样保留。P6/P7 的实际素材、次数及费用调用仍需单独批准。

> 适用范围：本文记录 P3–P5 的操作与历史入口。P6 从选原图到交付通过照片，以 `doc/P6_实战操作手册.md` 为准；两文冲突时以 P6 手册为准。

## 1. 现在只想查看 P5 图片

在运行工作台的终端按 Ctrl+C，等待在途任务结束，再启动：

```powershell
Set-Location F:\workflow-image
npm run pilot:serve
```

打开 <http://127.0.0.1:3211/>，Ctrl+F5 刷新。

1. 默认进入“03 人工审核”。
2. 审核范围选择“P5 · 已完成的 19 张”，点击“载入审核结果”。
3. 状态应为 17 通过、2 淘汰、0 待审。查看不会收费，不需要重新输入密钥。
4. 点击任一缩略图，在**当前页面弹窗**显示图片，而不是跳到新窗口。
5. 弹窗按钮：原图/结果/并排；滚轮或＋/−缩放；按住拖动；适应窗口、原尺寸、重置位置。按 1/2/3 切换视图，Esc 或“关闭”退出。相同视图间保留当前缩放和位置。
6. 读实际指令和 AI 理由后再决定；不确定可保留待审，不把“不确定”强制解释为淘汰。

已通过结果无需重审。历史单运行撤销与重审仍在“查看当前单个运行的结果与重审”折叠区，顶部填写准确运行 ID 后载入。

## 2. 页面分区

| 分区 | 用途 | 不会做什么 |
| --- | --- | --- |
| 01 批次准备 | 说明冻结清单的准备入口；折叠区保留单任务规划、变体、阶段批准 | 创建与预览不会直接调用模型 |
| 02 工作流执行 | 载入清单、核对摘要与分项额度、批准；显示队列活动，链接 n8n | 刷新/查询不会推进任务 |
| 03 人工审核 | P5 或当前批次分页看图，弹窗比较，写理由通过/淘汰 | AI 不代替人批准 |
| 04 导出与报告 | 当前运行、整个批次和 P5 分别导出；已有效包复用 | 未审/淘汰不导出，不赋训练用途 |
| 高级/模拟工具 | 保留创建模拟、启动模拟、假供应商核实、技术日志 | 不使用它运行真实批次 |

顶部“当前运行 ID”只用于已有单运行的载入、暂停、重审、导出。批次 ID 在执行页单独填写。不要把它们混用。

## 3. n8n 的真实职责

```text
宿主准备素材及清单 → 工作台批准本摘要与请求上限
→ n8n 预检 → Queue Next Step（202）→ Wait → Read Step Progress
→ 成功再推进下一步／异常停止
→ 工作台人审 → 人工通过项导出
```

- **n8n**：手动控制推进、等待、查询和暂停/恢复；画布节点与执行详情反映实际批次状态。
- **Windows 宿主 worker**：读取同一个持久队列执行一个阶段，持有 API key，处理图片、安全网络、防重与存盘。
- **SQLite**：F: 的持久队列及单任务台账是恢复依据；n8n 关闭或断开不会抹掉单任务状态。
- **你**：批准清单/上传范围，判断异常如何处理，逐图做最终质量决定。

n8n 不能自动调用人审 approve/reject；工作流里没有供应商 key 或图片二进制。画布成功抵达 Await Human Review 仅代表程序阶段结束，不代表图片质量合格。

## 4. Windows 与 Docker 如何衔接

n8n 和 image-api 沿用 Docker 内部 `http://image-api:3210`，宿主发布 5678/3210 均为 127.0.0.1。image-api 只通过 HTTP 将已批准的“下一步”写入 `runtime-data/batches/`。Windows worker 通过本地同一目录读取；**没有新增跨容器宿主端口，没有伪造 Host，没有让容器读取 G: 或继承 PowerShell key**。

宿主与 Docker 两边使用相同项目 `runtime-data`；批次 manifest 的路径不含密钥。控制状态只返回 batch/step/run ID、计数和固定错误码，不把单任务中的 Windows 绝对路径回传给 n8n。

## 5. 准备一份清单（不执行）

原图必须先存在于项目受控索引，使用已确认类别与同源组。选择文件放在 `runtime-data/`，不能随意传磁盘路径、域名或模型到 HTTP 接口。

选择文件格式示例（只是格式，不是获批 P6/P7 任务）：

```json
{
  "phase": "probe",
  "collection": "unassigned",
  "sources": [
    { "sourceId": "替换为索引里的原图ID", "variants": 1 }
  ]
}
```

然后执行：

```powershell
node scripts/batch-control.mjs prepare --id <新批次ID> --selection runtime-data/<选择文件>.json
```

结果：受控原图按内容哈希复制到 `runtime-data/batch-inputs/`；冻结 manifest 到 `runtime-data/batch-manifests/`；批次库到 `runtime-data/batches/<ID>/batch.sqlite`。这只是冻结，**不消耗真实请求、不表示已批准**。

清单包含规则内容、精确模型、源哈希、组、候选身份、阶段请求上限、每笔≤10的操作限定 grant。只有你在工作台批准清单摘要后，worker 才能执行。变更源图、模型、规则或次数必须新建清单和新批准，不能修改旧数据库。

### P6/P7 约束

- P6：300 候选、至少3类，每类≥30；每原图组最多2个变体。
- P7：10批×100候选，campaignId/chunkIndex/predecessorId 固定；下一批批准前核对上一批程序完成、人审终结及通过项有效导出。
- 现有 data-one 索引为80个目录项，且含同源重复及校准组。每组最多2变体时**不足300张**。真正准备P6前先补足素材索引、类别配额与人工质检标准，不能调大 count 凑数。
- 本轮没有创建已批准的 P6/P7 manifest，也没有消费旧P5 grant。

## 6. 批准与宿主 worker

1. 在工作台“02 工作流执行”输入批次 ID，点击“载入/预检”。
2. 核对候选数量、清单摘要、生图/规划/审核上限。勾选上传范围，填写理由，点“批准冻结清单”；批准不会执行。
3. 在 Windows PowerShell 当前窗口安全设置 IMAGE_API_KEY/VISION_API_KEY（沿用原手册隐藏输入方式），启动 worker：

```powershell
Set-Location F:\workflow-image
node scripts/batch-control.mjs worker --id <批次ID>
```

worker 只领取控制面已排队的一步，不自己循环推进所有候选。没有密钥会在发送前失败；队列暂停则不领取下一步。按Ctrl+C后等待当前阶段结束再退出。

## 7. 导入与执行 n8n（需由你明确执行）

**当前 Docker 未运行，以下操作未在本轮实际执行。** 先启动 Docker Desktop，然后确认固定镜像服务。以下启动/导入会更改现有运行实例，不是预检：

```powershell
docker compose -f deployment/compose.yaml up -d
docker compose -f deployment/compose.yaml exec -T n8n n8n import:workflow --separate --input=/workflows/pilot
```

Git Bash 版本必须加 `MSYS_NO_PATHCONV=1`。不要随意重导入修改过的旧画布；如已经在编辑器改过内容，先导出自己的画布并比较再决定。

打开 <http://127.0.0.1:5678/>，找到新增画布：

| 画布 | 用途 |
| --- | --- |
| Image Batch / Execute · Approved Manifest | 预检批准 → 下一步排队 → 5秒Wait → 查询；成功继续，暂停/未知/需要人工时停止 |
| Image Batch / pause · Bound Control | 阻止领取下一步，保留在途 |
| Image Batch / resume · Bound Control | 明确恢复；未知视觉调用仍需核实，不盲重发 |
| Image Batch / status · Bound Control | 只读状态 |

在 `Batch Settings` 填真实 batchId 和工作台显示的 fingerprint，再点 **Execute Workflow**。不会自动批准缺少授权的任务。

观察节点：
- Read Batch Preflight：输入图片快照是否可读，摘要是否匹配。
- Check Approved Manifest：是否有你对该摘要的批准。
- Queue Next Step：返回202，包含稳定stepId；不是“已生图”。
- Wait Before Status：等待5秒，不收费。
- Read Step Progress：查看current.stage/runId、completedSteps、state。
- Route Step State：ready推进，queued/running等待；unknown/blocked/needs_human/paused停止。
- Await Human Review：阶段结束，去工作台审核，不自动通过。

每步最多等待30分钟；到限工作流停止并提示检查宿主worker，**不把到限当作未受理、不自动重发**。批次总执行上限24小时，可从持久状态继续。

原4条 `Pilot / ... Local Fixture Only` 画布仍只是模拟控制，不用于P6/P7真实运行。

## 8. 执行历史与 F/G 存储

活跃 n8n 数据库、加密密钥、批次库仍在 F:，不迁盘。可选配置 `deployment/compose.history.yaml` 只保存控制元数据，按7天/最多10000条清理；它尚未启用：

```powershell
docker compose -f deployment/compose.yaml -f deployment/compose.history.yaml up -d
```

这是可选的运行配置更新，会重建受影响容器，应在无在途工作流并完成备份后由你明确执行。新 Image Batch 画布继承实例历史策略；旧模拟画布仍不保存历史。

G: 用于素材与显式报告/备份归档，不作为当前活跃数据库。归档必须先核对内容和目标目录：不复制密钥到普通报告，不把签名结果URL或真实调用库当成公开记录。G: 不在线时不静默写到其它盘。当前没有自动归档任务，也没有因为“G盘容量够”迁移数据库。

## 9. 失败与恢复

| 状态 | 下一步 |
| --- | --- |
| draft / APPROVAL_REQUIRED | 回工作台核对清单并批准 |
| queued一直不变 | 检查Windows worker是否启动、项目目录是否与Docker共享 |
| BATCH_HOST_WORKER_WINDOWS_REQUIRED | 错把worker放进容器；在Windows宿主运行 |
| blocked / API_KEY_REQUIRED | 设置正确终端凭据，明确恢复同一步；不要新增operation |
| unknown / review_unknown | 保留挂账；生图只恢复已绑定probe，未知视觉调用需外部证据或独立批准，不自动补问 |
| needs_human | 规划不满足规则或变体不足；旧清单保留，新决定不能静默改源图/指令 |
| paused | 在途保留；你确认后恢复，不触发重发 |
| BATCH_MANIFEST_CONFLICT | 文件/摘要变了；停止，查清单，不手改库 |
| P7_PREDECESSOR_* | 上一批尚未完成人审和有效导出，不准下一批 |

GET状态只读，不自动完成或推进。n8n超时或进程崩溃不删除批准；worker租约到期只按原单任务状态核实，不能当作重新付费许可。

## 10. 独立操作验收

- [ ] 默认审核页能看到P5状态，不误点模拟创建。
- [ ] 点击图片弹窗出现；原图/结果/并排、缩放拖动、Esc关闭均可用。
- [ ] 用隔离非收费夹具完成批次入队、独立worker、查询和暂停恢复。
- [ ] Docker启动后导入并在n8n真实执行一次控制画布，能看到等待节点与步骤进度。
- [ ] n8n重复点击不会新增收费operation，未知阶段停止。
- [ ] 人工决定后导出；重复导出复用有效包，撤销后校验拒绝。
- [ ] 确认F/G备份与历史保存策略后，再准备P6的素材与额度。

本轮完整测试285项通过、0失败；三组生成物一致性通过；项目校验32 JSON、138脚本、3 PNG。本地HTTP/worker隔离端到端、生成连线与浏览器桌面/390px窄屏、弹窗切换/并排/缩放/关闭已验收。P5仍17通过、2淘汰，真实请求预留仍32，未新增收费调用。**Docker未运行，n8n运行时导入、真实Wait/IF节点和可选历史保存尚未实机验收**。P6/P7真实候选及费用调用未执行。
