import { createLocalServer } from '../lib/local-server.mjs';
const port = Number(process.argv[2] ?? 3210);
if (!Number.isSafeInteger(port) || port < 1024 || port > 65535) throw new Error('INVALID_PORT');
const isolatedContainer = process.argv[3] === '--container';
const server = createLocalServer({ isolatedContainer });
server.listen(port, isolatedContainer ? '0.0.0.0' : '127.0.0.1', () => console.log(`Image Workflow ready: http://127.0.0.1:${port} (simulation_only)`));
for (const signal of ['SIGINT', 'SIGTERM']) process.on(signal, () => server.close(() => process.exit(0)));
