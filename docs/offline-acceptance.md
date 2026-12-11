# 离线验收样例

日期：2026-10-27。运行 ID：`acceptance-20261027`。

## 实际结果

- 持久化登记 3 条样例任务。
- 模拟预留 3 次请求；真实 API 调用为 0。
- 保存 2 张脚本绘制的模拟结果，其中 1 张在数据库关闭重开后恢复保存。
- 1 条模拟提交保持 unknown，没有自动重发。
- 自动化技术审核通过 1 张、淘汰 1 张；未进行人工图像质量验收。
- 导出 1 条通过记录，图片和清单读回检查成功。
- 所有记录标记 `simulation_only`，导出标记 `training_eligible: false`。

## 交付文件

运行目录：`F:\workflow-image\runtime-data\simulation\acceptance-20261027`。

- [SQLite 台账](../runtime-data/simulation/acceptance-20261027/ledger.sqlite)
- [JSONL 清单](../runtime-data/simulation/acceptance-20261027/exports/export-ee0e991c-7b52-454c-aee0-0f4f430842bc/manifest.jsonl)
- [CSV 清单](../runtime-data/simulation/acceptance-20261027/exports/export-ee0e991c-7b52-454c-aee0-0f4f430842bc/manifest.csv)
- [导出统计](../runtime-data/simulation/acceptance-20261027/exports/export-ee0e991c-7b52-454c-aee0-0f4f430842bc/summary.json)

该目录为明确交付样例，不列入临时清理。其内容共 9 个文件、113,953 字节，运行数据不会纳入普通源码分发。

## 验证结论

35 项自动化测试全部通过；工作流生成物一致；5 个 JSON、15 个脚本语法和三张输入 PNG 静态检查通过。模拟闭环验证的是软件状态和关联，不验证真实模型编辑效果、训练收益或团队权限。

真实接口文档、上传与训练许可、预算和部署条件仍未提供，因此没有推进真实调用或安装。接入检查保持阻断。
