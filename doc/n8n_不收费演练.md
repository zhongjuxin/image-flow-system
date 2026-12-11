# n8n 不收费演练

本演练只处理一张预制几何夹具，不读取 G: 原图、不调用中转站、不需要供应商 API key。它用于熟悉 n8n 手动执行、等待、节点输入输出和执行记录；不是 P6/P7、真实生成或人工质检验收。

## 打开正确画布

直接打开：<http://127.0.0.1:5678/workflow/imageLocalRehearsal01>

名称为 **演练 / 本地夹具 · 不收费 · 点此执行**。画布包含六个执行节点和一张操作说明便笺，已导入、未发布、未激活。原来名为“不收费演练画布”的空工作流保持不变，不是本演练入口；旧九条模拟画布也保持不变。

## 你如何操作

1. 打开上述地址；登录仍用本项目 n8n 的所有者账号。
2. 确认看到连续节点，而不是 Add first step。
3. 点画布下方 **Execute Workflow / 执行工作流**，不要点右上角 Publish。
4. 节点依次运行：
   - 01 点击执行开始演练：手动入口。
   - 02 登记一个本地夹具任务：固定 1 张、并发 1、模拟请求上限 1。
   - 03 启动本地模拟：普通模拟 Runner，不走真实批次接口。
   - 04 等待五秒（不收费）：等待实际模拟任务结束，不调用模型。
   - 05 查询实际台账状态：从本地服务读取已保存图片数与请求计数。
   - 06 确认演练成功：验证台账为 simulation_only、已保存 1、模拟请求数 1。
5. 完成后点最后节点，看 Output：`fixture_images:1`、`simulated_requests:1`、`real_api_requests:0`、`training_eligible:false`。
6. 再执行一次，仍复用同一个模拟任务，请求数不会增长。不会自动通过图片或导出。

固定运行 ID：`n8n-rehearsal-local-v1`。运行目录：`runtime-data/pilot/n8n-rehearsal-local-v1/`。全部是可重建模拟资产，不能当成真实数据。

## 已验证事实

固定 n8n 2.44.7 运行时执行成功：六个节点均 success，Wait 约 5 秒。真实请求预留仍为 32，P5 图片与决定未改变；新增前后原有十条工作流内容摘要一致。全量 287 项测试通过、0 失败；项目校验 33 JSON、140 脚本、3 PNG。

执行时可能出现内部 Python runner 缺失提示；本流程没有 Python 节点，JS runner 正常注册且流程已成功，不为本演练安装 Python 或修改运行镜像。

专用演练画布保存本流程成功、失败与手动执行信息（只有模拟控制元数据）；未更改实例全局历史策略或其它画布设置，不迁移 F:/G: 数据。

## 文件与生成

- 源生成器：`scripts/build-rehearsal-workflow.mjs`。
- 生成物：`workflows/rehearsal/imageLocalRehearsal01.json`；不要手改生成物。
- 一致性检查：`node scripts/build-rehearsal-workflow.mjs --check`。
- 如需重新导入，先比较 n8n 中的版本，不覆盖你在编辑器中的后续修改。本次只导入一条，不执行全目录覆盖。

演练完成后才继续验证 Image Batch 真实控制队列；本次不声称已验证 Windows worker 的整批收费运行或 P6/P7 数据质量。
