# 本地系统搭建：验收记录与操作入口

日期：2026-10-30。执行边界：**只搭系统，不生图**。没有读取/使用 API Key，没有调用中转站或视觉模型；结果是已有几何夹具的本地拷贝，永久不可训练。

## 一、当前交付状态

| 能力 | 结果 |
| --- | --- |
| 本地 SQLite 台账、请求/预算预留、防重、租约 | 已实现并测试 |
| 并发执行、暂停/恢复、unknown 保守占并发和预算 | 已实现并测试 |
| 原图被替换时在提交前拒绝、输出冲突不覆盖 | 已实现并测试 |
| 受控 PNG 素材目录导入、内容去重、模板生成多条指令 | 已实现；无外部上传，不是 AI 看图 |
| 浏览器分页、原图/指令/结果对照、逐图决定与撤销 | 已实现；actor 仅本机审计标记 |
| 冻结审核 revision、每片最多 1,000、JSONL/CSV/图片读回 | 已实现；205 项跨页测试通过 |
| n8n start/status/pause/export 四条 Pilot 画布 | 已导入，并在 n8n 2.44.7 实际执行成功 |
| Playground Images API 请求预览 | 已对照本地 Playground 源码实现，完全离线 |
| 真实图像 API、AI 看图写词、AI 语义审核 | 仍未开通；任何真实 Provider 调用都会被阻断 |
| PostgreSQL/Redis 多 Worker 生产架构 | 未部署；当前采用本地单进程 SQLite Pilot |

**不能把本次交付称作“十万张真实生图系统已经验收完成”。**已完成的是可运行的本地执行与审核底座，以及 300/1,000 夹具规模、十万条元数据验证。

## 二、启动与关闭

### 推荐：独立本地工作台，不需要 Docker

```powershell
Set-Location F:\workflow-image
npm run pilot:serve
```

打开 <http://127.0.0.1:3211/>。Ctrl+C 先暂停后台新任务，再退出。数据保存在 `runtime-data/pilot/`。

### n8n 模式：使用现有 Docker 栈

```powershell
Set-Location F:\workflow-image
npm run stack:up
```

- Pilot 工作台：<http://127.0.0.1:3210/pilot.html>
- n8n：<http://localhost:5678>
- 服务间请求使用 `http://image-api:3210/api/pilot/runs/...`，不经过宿主网络，不伪造 Host。
- 四条 Pilot 控制画布均未激活，先在 `Pilot Settings` 填已有 run_id。

生成与导入：

```powershell
npm run pilot:workflows
docker compose -f deployment/compose.yaml exec -T n8n n8n import:workflow --separate --input=/workflows/pilot
```

Git Bash 的导入命令前加 `MSYS_NO_PATHCONV=1`。关闭：`npm run stack:down`，不加 `-v`。

## 三、明早十分钟验收

1. 创建 20 条批次，启动，确认累计请求=20、保存=20、unknown=0。
2. 逐图复核：填写理由，通过 1 条、淘汰 1 条；结果不能无理由提交。
3. 下一页/首页/按状态筛选，检查不是一次加载全部图片。
4. 导出通过项；包应只有 1 条，通过 JSONL/CSV 与图片哈希读回。
5. 撤销已通过决定，对应导出包状态变 revoked。
6. 创建 300 条或输入已存在的 `final-local-300` 查看结果。
7. 运行 1,000 条模拟 CLI；相同 run-id 相同配置续跑不会重复提交。
8. 看页脚：`API calls: 0`、`simulation_only`、`training_eligible: false`。

## 四、命令行

```powershell
npm run pilot:fake:20
npm run pilot:fake:300
npm run pilot:fake:1000
npm run pilot:benchmark
```

恢复使用相同参数和 `--run-id`；配置变化拒绝写入旧批次。模拟预算单位不是真实货币。

受控素材规划：将 PNG 放入 `runtime-data/pilot-inputs/<情况目录>`，不接外置盘也可测试。随后：

```powershell
node scripts/pilot-plan.mjs --input-root runtime-data/pilot-inputs/my-case --variants 3 --max-tasks 300 --scenario background-change-v1
```

命令输出 plan_file。执行本地假供应商链路：

```powershell
node scripts/pilot-run.mjs --provider fake --plan <plan_file> --run-id local-case-001
```

`<plan_file>` 换成上一步路径，含空格时加引号。该模式不会上传素材，生成结果仍是夹具。当前只支持背景场景三条模板，不假装具备任意情况 AI 分析。

## 五、实测与证据

| 项目 | 结果 |
| --- | --- |
| 300 条夹具，`final-local-300` | 300 保存，0 unknown，0 failed；约 3.82 秒 |
| 1,000 条夹具，`final-local-1000` | 1,000 保存，0 unknown，0 failed；约 15.86 秒 |
| 十万条元数据 | 500 页 × 200；约 3.7–3.8 秒，RSS 增长约 52–57 MiB，无图片输出 |
| 浏览器批次 `api-test-20` | 启动保存 20 条，审核决定实际写入数据库 |
| n8n Pilot 联调 | start/status/export/pause 全通过；20 保存、1 条导出、paused=true |
| 全量回归 | 94 项全部通过 |
| 项目检查 | 五条旧画布+四条 Pilot 生成物一致；JSON 和前后端脚本语法通过 |
| 真实图像/视觉请求 | 0 |

n8n 最终版本证据：`runtime-data/pilot-n8n-acceptance/n8n-pilot-dfcf2731-9e49-4151-ad5f-b6db7e0ebc52/report.json`，同目录保留四份 `.log`。这些日志是夹具测试记录，不是生产 API 验收。

夹具速度不能推算供应商生图速度；十万条元数据不代表十万张图吞吐或存储已验证。

## 六、Playground 对齐

只读核对：`F:\gpt-image-playground\src\lib\openaiCompatibleImageApi.ts`。

- 39–43 行：`images/generations` / `images/edits`。
- 503–531 行：`model/prompt/size/output_format/moderation/quality`。
- 552–555 行：图片字段 **`image[]`**。
- 226–249 行：返回 `b64_json` 或 URL。

没有读取浏览器 localStorage、没有复制密钥、没有修改 Playground。

模型仍未确认：旧说明为 `gpt-image-2`，口述为 `gpt-image-sunburst`。离线预览不猜测实际模型。

```powershell
node scripts/probe-provider.mjs
```

现在只输出离线请求预览；旧 `--edits` 会返回 `REAL_PROBE_DISABLED_SETUP_ONLY`，退出 1，绝不发请求。以前文档中的收费探测步骤不适用于本轮“只搭建”验收。

## 七、未来启用真实调用前

1. 明确批准真实模型、上传素材、预算、并发、失败计费和训练用途。
2. 实现经过测试的安全下载/超时/响应解析，不能把当前阻断类直接解除就上线。
3. 完成 1→20→300 的真实能力/质量/费用验证，300 张全量人审。
4. AI 看图、写词与语义审核需另行适配，现有模板规划不能替代。
5. 扩大到十万张需真实压力、长时间运行、磁盘和备份验收，不因本次元数据压测跳过。

## 八、安全与保留

- 只回环访问；Origin、Host、JSON 大小和写入标记保留。
- unknown 不重发；generated 只补下载/落盘；已存图跳过。
- SQLite 写提交意图在先，假供应商调用在后。
- 运行中原图哈希不符会在请求前阻断。
- 结果不物理删除；审核追加历史并用 revision 防冲突。
- 审核撤销可冻结包下载记录，已外发副本不能自动召回。
- 外置数据盘未挂载、未写入、未改权限。工作区 F: 保持可用即可。
- 本轮测试中间产物见[逐文件清理清单](pilot-cleanup-inventory.md)，约 355 MiB，未经确认不删除。
