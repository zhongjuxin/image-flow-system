# n8n 联调验收记录

日期：2026-10-27。环境：n8n 2.44.7（官方镜像，按 digest 固定）+ 本地工作流服务，全部在 Docker 内运行，端口仅回环。

## 结论

四条画布流程已在真实 n8n 运行时执行成功，`status: success`，没有人工干预地完成了登记、串行批准、模拟生成、恢复保存、逐图审核和受控导出。**整个过程调用真实图像 API 的次数为 0，导出不可训练。**

## 实测结果

| 流程 | 执行 | 观察到的结果 |
| --- | --- | --- |
| `imageMainLocal03` | 成功 | 登记 3 条任务，逐个批准并模拟生成，3 张进入待审核；请求计数 3 |
| `imageReviewLocal03` | 成功 | 记录 1 次 approve，带操作者与理由 |
| `imageExportLocal03` | 成功 | 导出 1 条已通过样本，读回校验通过 |
| `imageRecoverLocal03` | 成功 | 恢复 1 张未保存结果；unknown 未被重发，计数仍为 2 |

运行 ID 与最终状态（经收尾清理，运行目录已删除，以下为当时记录）：

- `n8n-accept-5df48026-0808-4ca8-86d3-6b74b96b8c6f`：approved / rejected / review_pending，导出 `export-199302df-810c-41cc-a2c8-d4040de91450`。
- `n8n-recover-dd3c9943-7a0a-45e1-b72c-036d00dfaab8`：review_pending / unknown / awaiting_approval，预留请求 2，未新增提交。
- `n8n-3`：此前由画布主流程手工执行产生，随后通过浏览器完成 1 次审核与导出（`export-4d4dbd69-b2a3-4ae3-9048-75e139986570`）。

验收脚本为 `scripts/verify-n8n.mjs`，报告在 `runtime-data/n8n-acceptance/report.json`，各流程原始输出为同目录 `*.log`。脚本执行完会把四条画布流程重新导入为占位符版本，避免测试用的固定 `run_id` 留在模板里。需要重新生成运行数据时执行 `npm run verify:n8n`（先 `npm run stack:up`）。

## 联调中发现并修复的问题

1. **同一运行的并发写入冲突。** HTTP 节点默认把多个输入当作可并行批次，三张图的 approve 同时到达，返回 `RUN_BUSY`。改为显式 `Loop Over Items`（batch size 1）逐条串行，并在 HTTP 选项里把批量设为 1 与 100 ms 间隔（双保险）。
2. **Windows 路径转换导致导入 0 个工作流。** Git Bash 把 `--input=/workflows` 改写成 Windows 路径。导入命令必须加 `MSYS_NO_PATHCONV=1`。
3. **`internal: true` 网络不发布宿主端口。** Docker Desktop 下容器互通但本机 5678/3210 不可达，改为普通桥接网络，端口仍只绑 `127.0.0.1`。
4. **审核卡片图片部分显示失败。** 六个预览请求并发时争用运行锁，5 个返回 409。预览改为不加锁，新增并发回归测试。
5. **导出路径显示为容器内路径。** 接口新增 `display_directory`，返回宿主可定位的 `runtime-data/simulation/...`。
6. **`n8n execute` 与运行中实例争用 5679 端口。** 在容器内执行时设置 `N8N_RUNNERS_BROKER_PORT=5681`。

## 明确未验证

- 真实供应商接口、真实下载、真实异步轮询与计费。
- n8n 编辑器内的可视化编辑（所有者账号尚未创建，无法登录；工作流通过 CLI 导入与执行验证）。
- `Wait` 节点的人工恢复入口；当前人工关口由审核工作台承担。
- 多实例并发、PostgreSQL、团队权限、训练代码读取导出包。
- 浏览器实测基于 Chromium（ZCode 内置 IAB），未覆盖 Safari/Firefox。
