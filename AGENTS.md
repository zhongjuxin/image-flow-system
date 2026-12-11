# 项目执行规则

- 原始实施依据：`doc/n8n_API图生图训练数据工作流_实施规划.md`。真实供应商接口、授权和预算未确认前，`config/offline-limits.json` 的 `real_api_enabled` 必须保持 `false`；模拟结果不得标记为 API 验收或可训练数据。
- 运行时只用项目已固定的 n8n 2.44.7 镜像与现有 Node.js 24；不引入 npm 运行依赖，不改 n8n 源码，不安装社区节点。
- 改动后必须全绿：`node --test`、`node scripts/build-workflow.mjs --check`、`node scripts/build-image-workflows.mjs --check`、`node scripts/validate-project.mjs`。
- `workflows/*.json` 中除 `image-edit-preflight.json` 外的四条画布流程由 `scripts/build-image-workflows.mjs` 生成。修改 `lib/`、`scripts/build-*.mjs`、`presets/`、`config/offline-limits.json` 或 `examples/tasks.jsonl` 后重新生成，不手改 JSON 内的代码或连线。
- 服务只监听 `127.0.0.1`（5678 n8n、3210 工作台）。不得改为 `0.0.0.0`、移除回环校验、关闭 `X-Image-Workflow` 写入标记或跨站校验来“修”连通性问题。
- 运行数据全部在 `runtime-data/`：n8n 数据库与 `N8N_ENCRYPTION_KEY` 在此目录，必须单独安全备份，不得提交、复制进模板或随包分发。
- `node scripts/check-readiness.mjs` 在真实接口资料未齐备时退出码为 2，这是接入阻断，不是测试失败。
- 修改画布工作流后需重新导入：`docker compose -f deployment/compose.yaml exec -T n8n n8n import:workflow --separate --input=/workflows`（Git Bash 下加 `MSYS_NO_PATHCONV=1`，否则容器路径会被转换）。
- 在 n8n 容器内跑 `n8n execute` 必须设置 `N8N_RUNNERS_BROKER_PORT=5681`，否则与已运行实例的 5679 端口冲突。
