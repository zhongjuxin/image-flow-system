# Image Flow System · 图生图训练数据生产系统

> **A local-first pipeline for producing image-editing training datasets.** It replaces manual
> "upload → wait → download → filter" playground work with an auditable, budget-gated production
> line: a SQLite ledger tracks every task, attempt and review decision, n8n provides batch-level
> control, and all paid API steps are disabled by default and require explicit per-stage human
> approval. Simulated outputs are permanently marked `simulation_only` and never eligible for
> training.

![Node.js](https://img.shields.io/badge/Node.js-%E2%89%A5%2024-339933)
![n8n](https://img.shields.io/badge/n8n-2.44.7-EA4B71)
![零运行依赖](https://img.shields.io/badge/npm%20deps-0-blue)
![License](https://img.shields.io/badge/license-MIT-green)
![Platform](https://img.shields.io/badge/platform-Windows-lightgrey)

---

## 1. 它解决什么问题

用 Playground 网页手工生产图生图训练数据时，工作量随图片数量线性增长：逐张上传、等待、下载、命名、关联提示词、筛选。更关键的是**没有台账**——任务中断后，无法回答"哪张已完成、哪张可能已付费、哪张应该重做"，出错也无法追溯到具体环节。

本系统把三类工作分开，让人只留在必要判断上：

| 角色 | 职责 |
| --- | --- |
| **人** | 情况规则、预算批准、质量标准、疑难复核、最终验收 |
| **程序** | 扫描、排队、限流、提交、下载、记账、恢复、导出 |
| **n8n** | 批次流程可视化，提供启动 / 暂停 / 监控 / 导出控制入口 |

一条任务在系统里的完整血缘：**原图 → 任务（编辑指令）→ 尝试（计费单位）→ 结果 → 审核 → 导出**，每一步都落在 SQLite 台账并可追溯到文件哈希。

## 2. 核心设计

1. **n8n 管批次，程序管图片**。画布不搬运大图、不做十万次等待；复杂错误处理留在可单测的代码里，n8n 只做控制面。
2. **台账与文件分离**。SQLite 保存关系与事务（任务、尝试、审核、导出），PNG 走文件系统并记录 SHA-256；数据库不塞 base64，文件损坏可被发现。
3. **默认安全的真实调用门禁**。`config/offline-limits.json` 的 `real_api_enabled` 默认 `false`；真实任务必须逐阶段预览、确认上传并人工批准，任何付费步骤前执行 DNS 预检；供应商密钥只在启动终端的环境变量中读取，不进文件、数据库、日志或 n8n。
4. **unknown 不自动重发**。HTTP 超时 ≠ 上游未执行，盲目重试可能买到两张图却只知道一张；unknown 状态保持预算与并发占用，必须凭证据核实后才能流转。
5. **审核版本化与导出冻结**。审核携带 revision 防止旧页面覆盖新决定；导出冻结明确的结果版本与审核 ID，撤销决定让旧导出失效但保留证据用于复盘。
6. **可低成本故障注入**。假供应商能模拟"已接受后断连"、429、下载失败等付费风险场景，不必花真金验证恢复逻辑。

## 3. 架构

```mermaid
flowchart TB
    subgraph ENTRY["操作入口"]
        UI["审核工作台（web/）"]
        CLI["Pilot CLI（scripts/pilot-*.mjs）"]
        N8N["n8n 批次画布（workflows/）"]
    end
    subgraph APP["业务层（lib/pilot）"]
        HTTP["HTTP 路由 / service"]
        PLAN["受控目录规划器"]
        RUN["有限并发执行器"]
        REV["审核决定 + revision 校验"]
        EXP["冻结 / 分片导出"]
    end
    subgraph STATE["持久化状态（runtime-data/，不入库）"]
        DB[("SQLite 台账")]
        FS["PNG 文件与导出分片"]
    end
    PROV["Provider 边界：FakeProvider（故障注入）｜OpenAIImagesProvider（真实调用默认阻断）"]
    UI --> HTTP
    N8N --> HTTP
    CLI --> RUN
    HTTP --> RUN & REV & EXP
    PLAN --> DB
    RUN --> DB & FS
    REV --> DB
    EXP --> DB & FS
    RUN --> PROV
```

两种本地部署方式：**独立 Node 模式**（`npm run pilot:serve`，工作台 `127.0.0.1:3211`，无需 Docker）；**n8n 模式**（`npm run stack:up`，n8n 编辑器 `127.0.0.1:5678`，工作台 `127.0.0.1:3210`）。两种方式读取同一工作区数据，但不建议同时推进同一运行。

## 4. 快速开始

环境要求：Node.js ≥ 24（零 npm 运行依赖，无需 `npm install`）；Docker Desktop（可选，仅 n8n 画布需要）。本项目在 Windows 10/11 + Git Bash 下开发与验收，命令示例兼容 PowerShell。

```bash
git clone https://github.com/zhongjuxin/image-flow-system.git
cd image-flow-system

npm test            # 全量回归（node:test，含模拟执行、HTTP、导出与契约）
npm run demo        # 纯命令行模拟闭环：关库重开 → 恢复下载 → 审核 → 导出读回
npm run pilot:serve # 启动审核工作台 → http://127.0.0.1:3211/
```

在 `http://127.0.0.1:3211/` 中创建 20 / 300 / 1,000 条模拟批次，体验暂停续跑、分页审核、分片导出。模拟批次不需要 Docker、不需要密钥、不发外部请求。

规模检查与（可选）n8n：

```bash
npm run pilot:fake:300     # 300 条夹具批次
npm run pilot:fake:1000     # 1,000 条夹具批次
npm run pilot:benchmark     # 十万条元数据登记与分页压测（零图片、零真实 API）

npm run stack:up            # Docker 启动 n8n 与工作台
npm run import:workflows    # 导入画布（Git Bash 下加 MSYS_NO_PATHCONV=1）
npm run verify:n8n          # 在真实 n8n 运行时验收批次控制画布
```

## 5. 命令速查

| 命令 | 作用 |
| --- | --- |
| `npm test` | 全量回归测试 |
| `npm run build` / `build:check` | 生成 / 校验画布 JSON（画布由脚本生成，不手改） |
| `npm run validate` | 项目级静态校验（脚本语法、schema、连线、PNG） |
| `npm run preflight` | 三项样例的字段与 PNG 检查（`api_call_permitted` 恒为 `false`） |
| `npm run readiness` | 真实接口资料完整性检查；**退出码 2 = 接入阻断，不是测试失败** |
| `npm run demo` | 纯命令行模拟闭环 |
| `npm run serve` | 原版工作流本地服务（`127.0.0.1:3210`） |
| `npm run pilot:serve` | Pilot 审核工作台（`127.0.0.1:3211`） |
| `npm run pilot:fake:<20/300/1000>` | 指定规模的模拟夹具批次 |
| `npm run pilot:benchmark` | 十万条元数据压测 |
| `npm run stack:up / down / status / logs` | n8n 容器栈生命周期管理 |

## 6. n8n 画布

部署后均为未激活状态，只由手动触发：

| 文件 | 用途 |
| --- | --- |
| [image-edit-main.json](workflows/image-edit-main.json) | 登记运行、串行批准并模拟生成三条任务，停在人工审核 |
| [image-recovery.json](workflows/image-recovery.json) | 重开后的恢复：只补保存结果，不重发生成 |
| [image-review.json](workflows/image-review.json) | 记录单张图的通过 / 淘汰 / 重做决定 |
| [dataset-export.json](workflows/dataset-export.json) | 只导出已通过审核的样本 |
| [image-edit-preflight.json](workflows/image-edit-preflight.json) | 画布内纯字段校验，不读图、不联网 |
| `workflows/pilot/` | Pilot 批次控制画布（start / status / pause / resume / export 与批次执行） |
| `workflows/rehearsal/` | 不收费演练画布（六步本地模拟） |

> 恢复、审核、导出画布中的 `Run Settings` 节点需先填入自己的 `run_id`（及审核的 `artifact_id` / `decision` / `reason`）；占位空值会被拒绝，不会误通过任何样本。

## 7. 安全与授权边界

系统的安全声明不依赖约定，而是写在代码与配置的门禁里：

- **只监听回环地址**：n8n（5678）、工作台（3210 / 3211）均绑定 `127.0.0.1`；工作台额外校验请求来源、Host、写入标记（`X-Image-Workflow`）与 JSON 大小。
- **密钥永不落盘**：供应商密钥只从启动终端的环境变量读取；n8n 不持有任何供应商凭证；`runtime-data/`（含 n8n 加密密钥）已被 `.gitignore` 排除，必须单独安全备份。
- **真实调用默认关闭**：`real_api_enabled: false`；真实单任务必须逐阶段预览、确认上传并人工批准；AI 配对审核仅给出建议（`approved: false`），最终以人工决定为准。
- **预算在事务内预留**：请求数与候选数超限即拒绝，unknown 保持占用；成本字段宁缺勿估，不拿 token 用量换算金额。
- **输入输出强约束**：图片路径只允许受控目录内的相对 PNG（拒绝 URL、绝对路径、设备名与越界）；输出经 PNG 结构校验并按 SHA-256 入账。
- **模拟结果不可训练**：模拟导出恒标记 `simulation_only` / `training_eligible: false`；导出准入拒绝模拟数据、旧 revision 与已撤销审核。
- **外部代码边界**：运行时只用固定 n8n 2.44.7 官方镜像与 Node.js 内置能力，不引入 npm 运行依赖，不改 n8n 源码，不装社区节点。

## 8. 分阶段验收状态

本项目按"先修正确性，再加真实调用，最后扩量"推进，每个阶段有独立验收记录：

| 阶段 | 验收内容 | 状态 |
| --- | --- | --- |
| P0–P2 | 模拟底座缺陷修复（过期锁 / 幂等 / 半文件发布）、生命周期补齐（unknown 核实、多尝试、撤销重审、导出状态机） | ✅ 完成 |
| P3 | 接口安全底座（固定 DNS、TLS 校验、下载允许列表、限流与费用证据台账）+ 真实模型单张贯通 | ✅ 完成 |
| P4 | 五类缺陷（漏油 / 螺栓缺失 / 螺栓松动 / 裂纹 / 部件形变）看图规划与配对审核小样 | ✅ 人工认可 |
| P5 | 20 张真实生成（1 + 19）：17 人工通过、2 淘汰，通过项全部有已校验导出包 | ✅ 完成（`training_eligible: false`） |
| P6 | 首轮真实批量试运行（112 候选：74 生成、56 通过、18 淘汰、38 失败待补跑；归档与交付未执行） | 🔶 试运行中 |
| P7 | 正式批量生产 | ⛔ 未批准 |

**诚实口径**：真实小样通过 ≠ 批量生产已验收；训练授权与 AI 自动批准保持关闭；模拟结果不作为训练数据；`npm run readiness` 在接入资料未齐备时退出码 2 是预期的阻断状态。

## 9. 项目结构

```text
lib/pilot/         业务核心：台账、并发执行器、规划、审核、导出、Provider 边界
lib/production/    生产领域规则（尝试状态机、预算、限流、抽检统计、导出准入）与库结构设计
scripts/           CLI 与服务入口、画布生成器、项目校验脚本
web/               审核工作台与批次准备页面
workflows/         n8n 画布 JSON（由 scripts/build-*.mjs 生成，不手改）
config/            冻结配置：候选口径、预算、供应商边界（真实调用默认阻断）
doc/               方案、操作手册与分阶段验收记录（P1–P6）
docs/              实施状态、接入清单、试运行问题记录
tests/             node:test 全量回归
runtime-data/      运行数据（SQLite 台账、密钥、导出包）—— 已被 .gitignore 排除
```

## 10. 文档地图

**理解系统**

- [生图生产系统：架构、功能与开发说明](doc/生图生产系统_架构功能与开发说明.md) —— 问题定义、架构分层、设计取舍与方案比较
- [本地系统严格审查报告](doc/本地系统_严格审查报告.md) —— 已知缺陷清单（F01–F09）与工程诚实基线
- [文档索引](doc/README.md)

**操作与运维**

- [P6 实战操作手册](doc/P6_实战操作手册.md) / [P6 命令卡](doc/P6_命令卡.md) —— 当前真实批量操作入口
- [操作手册：单机自跑 v0.9](doc/操作手册_单机自跑_v0.9.md) —— 真实单任务完整操作、恢复与验收清单
- [工作台与 n8n 独立操作手册](doc/工作台与n8n_独立操作手册.md)
- [部署与运维](deployment/README.md)

**状态与扩展**

- [生产实施进度](docs/production-status.md) / [实施状态与测试记录](docs/implementation-status.md)
- [300 → 1,000 → 100,000 张分阶段方案](doc/300到1000到100000张_分阶段实施方案.md)
- [十万张图生图生产系统技术落地方案](doc/十万张图生图生产系统_技术落地方案.md)
- [生产系统部署与移交手册](doc/生产系统部署与移交手册.md)
- [供应商接入清单](docs/provider-intake.md)

## 11. License

[MIT](LICENSE) © 2026 zhongjuxin
