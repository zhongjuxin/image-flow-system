import { makePng } from './build-fixtures.mjs';
import { buildEditRequest } from '../lib/pilot/providers/openai-images.mjs';

// 搭建模式不能通过环境变量或旧 --edits 参数触发收费请求。
if (process.argv.slice(2).length) {
  console.error(JSON.stringify({ error: 'REAL_PROBE_DISABLED_SETUP_ONLY', api_call_permitted: false, note: '本轮仅搭系统。真实探测须另行批准并实现安全网络适配。' }));
  process.exitCode = 1;
} else {
  const request = buildEditRequest({
    baseUrl: 'https://api.example.com/v1',
    model: 'unconfirmed-model',
    instruction: '将背景改为纯灰色，保持主体形状、颜色和位置不变。',
    source: makePng(),
  });
  console.log(JSON.stringify({
    ...request.preview,
    model: null,
    model_status: 'unconfirmed',
    documented_model: 'gpt-image-2',
    user_reported_model: 'gpt-image-sunburst',
    note: '离线请求契约预览。没有读取密钥，没有查询模型，没有发送图片。',
  }, null, 2));
}
