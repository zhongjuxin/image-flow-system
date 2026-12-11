import { createPilotServer } from '../lib/pilot/server.mjs';
import { PilotService } from '../lib/pilot/service.mjs';
const port = Number(process.argv[2] ?? 3210);
if (!Number.isSafeInteger(port) || port < 1024 || port > 65535) throw new Error('INVALID_PORT');
const service = new PilotService();
const server = createPilotServer({ service });
server.on('error', (error) => { console.error(error.code === 'EADDRINUSE' ? `端口 ${port} 已被占用；未停止其他进程。` : '工作台启动失败'); process.exitCode = 1; });
server.listen(port, '127.0.0.1', () => console.log(`本地生产工作台：http://127.0.0.1:${port} — 模拟批次／显式批准真实单任务；正式批量与训练关闭`));
for (const signal of ['SIGINT', 'SIGTERM']) process.on(signal, async () => { await service.stop(); server.close(() => process.exit(0)); });
