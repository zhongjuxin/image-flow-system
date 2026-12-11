# 部署与运维

## 当前部署实况

2026-10-27 在本机部署并实测：

- Docker Engine 29.6.2，n8n 镜像 `docker.n8n.io/n8nio/n8n:2.44.7`，按 digest 固定：`sha256:942bc274709f27f99f7c6024a785d8e8f75ac06838cabcba448abb8d9127ec7b`。
- 两个服务同在一个桥接网络：`n8n` 与 `image-api`（同一镜像复用 Node 运行时，入口改为本仓库的 `scripts/serve.mjs`）。
- 端口仅绑定回环：`127.0.0.1:5678`（n8n 编辑器）与 `127.0.0.1:3210`（审核工作台）。
- 数据目录 `runtime-data/n8n`（n8n 数据库与加密密钥）与 `runtime-data/simulation`（业务台账与导出）。

```bash
docker compose -f deployment/compose.yaml up -d
docker compose -f deployment/compose.yaml ps
docker compose -f deployment/compose.yaml logs --tail 50
docker compose -f deployment/compose.yaml down     # 停止，数据保留
```

单独重建工作台（改了 `lib/` 或 `web/` 之后）：`docker compose -f deployment/compose.yaml restart image-api`。

修改画布工作流后重新导入（Git Bash 必须加 `MSYS_NO_PATHCONV=1`，否则 `/workflows` 会被改写成 Windows 路径）：

```bash
MSYS_NO_PATHCONV=1 docker compose -f deployment/compose.yaml exec -T n8n \
  n8n import:workflow --separate --input=/workflows
```

## 首次使用

n8n 编辑器首次打开要求创建所有者账号（邮箱 + 密码，最少 8 位）。本工具没有代为创建该账号，因此这一步需要人工完成；账号密码由组织凭据管理，不写入本仓库。工作流已导入且处于未激活状态，可以在 CLI 或创建账号后在画布中使用。

## 关键状态与备份

- `runtime-data/n8n/config` 保存 `N8N_ENCRYPTION_KEY`。丢失它会导致已保存凭据无法解密；它必须在组织秘密管理下单独备份，绝不进入模板包、镜像或版本库。
- `runtime-data/n8n/database.sqlite*` 是 n8n 自身库（工作流、账号、执行记录）。
- 执行历史已关闭保存（成功、失败、手动都不落库），但**业务台账在 SQLite 中独立存在**，执行历史不能代替台账。
- 备份顺序：停止写入 → 复制 `runtime-data/n8n` 与 `runtime-data/simulation` → 单独保存加密密钥。

## 网络与访问控制

- 容器网络已从 `internal: true` 改为普通桥接：`internal` 网络在 Docker Desktop 上不发布宿主端口，会导致本机无法访问。端口仍只绑定 `127.0.0.1`，局域网不可达。
- `image-api` 额外校验：仅接受回环来源（容器模式下允许同网络调用）、`Host` 为回环或 `image-api`、写入请求必须带 `X-Image-Workflow: local-v1`、拒绝跨站 `Origin`、请求体上限 64 KiB。
- n8n 通过自身账号体系登录；未完成所有者创建前，任何能访问 5678 的本机进程都可抢先注册，因此应先完成初始化再共享机器。
- 不要为了“方便访问”把端口改成 `0.0.0.0` 或关闭以上校验。远程协作需另行配置 HTTPS、反向代理与身份验证。

## 已知环境差异

- 容器内 Node.js 为 26.12.1，宿主为 24.18.0；两者都提供 `node:sqlite`，测试在宿主执行，联调在容器执行。
- n8n 启动日志中的 `getaddrinfo EAI_AGAIN api.n8n.io` 是 MCP 注册表刷新失败，属离线环境的预期噪声，不影响工作流执行。
- 容器内没有 Python，因此 n8n 的 Python 任务运行器不启动；当前所有 Code 节点都是 JavaScript。
- 在容器内执行 `n8n execute` 必须设置 `N8N_RUNNERS_BROKER_PORT=5681`，否则与已运行的实例争用 5679 端口。
- Docker Desktop 当前未配置 HTTPS 代理，拉取镜像依赖宿主 VPN；镜像已本地缓存，重启不需要重新拉取。

## 官方参考

- [Docker 安装](https://docs.n8n.io/hosting/installation/docker/)
- [执行配置变量](https://docs.n8n.io/hosting/configuration/environment-variables/executions/)
- [Code 节点](https://docs.n8n.io/integrations/builtin/core-nodes/n8n-nodes-base.code/)
- [工作流导入导出](https://docs.n8n.io/workflows/export-import/)
- [循环节点](https://docs.n8n.io/flow-logic/looping/)
