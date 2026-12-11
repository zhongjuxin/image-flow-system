import { preflight } from '../lib/preflight.mjs';
import { inspectTaskFiles } from '../lib/files.mjs';
import { root, loadTasks, loadConfig } from './common.mjs';

try {
  if (process.argv.length > 3) throw new Error('用法：node scripts/preflight.mjs [任务 JSONL 路径]');
  const tasks = await loadTasks(process.argv[2]);
  const [schema, preset, limits] = await loadConfig();
  const report = preflight(tasks, schema, preset, limits);
  if (report.valid) {
    report.files = await inspectTaskFiles(tasks, root, limits);
    report.file_checks_performed = true;
  }
  console.log(JSON.stringify(report, null, 2));
  process.exitCode = report.valid ? 0 : 1;
} catch (error) {
  console.error(JSON.stringify({ valid: false, api_call_permitted: false, error_code: 'INPUT_OR_FILE_CHECK_FAILED', message: error.code ? '读取输入失败；检查路径、权限及文件是否存在' : error.message }));
  process.exitCode = 1;
}
