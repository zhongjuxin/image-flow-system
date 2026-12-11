import { loadJson } from './common.mjs';
import { checkReadiness } from '../lib/readiness.mjs';

try {
  const report = checkReadiness(await loadJson('config/provider-readiness.json'), { generation: await loadJson('config/pilot-provider.json'), vision: await loadJson('config/pilot-vision.json'), single: await loadJson('config/pilot-single.json') });
  console.log(JSON.stringify(report, null, 2));
  process.exitCode = report.ready_for_adapter_implementation ? 0 : 2;
} catch {
  console.error('接入资料无法解析；本命令不授予真实调用权限。');
  process.exitCode = 1;
}
