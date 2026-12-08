/**
 * 直连探测内网 Opik OTEL 入口是否可达。
 *
 *   npm --prefix runtime exec tsx src/observability/opik-probe.ts
 */
import { loadRuntimeConfig } from '../config.js';
import { probeOpikOtel } from './opik-otel-exporter.js';

const config = loadRuntimeConfig();
const baseUrl = config.opikUrlOverride
  || process.env.OPIK_URL_OVERRIDE
  || 'https://test-openai-inner.speiyou.com/eval-backend/api';

const result = await probeOpikOtel({
  baseUrl,
  projectName: config.opikProjectName || process.env.OPIK_PROJECT_NAME || 'troubleshoot-odyssey',
  apiKey: config.opikApiKey || process.env.OPIK_API_KEY,
  workspace: config.opikWorkspace || process.env.OPIK_WORKSPACE || process.env.OPIK_WORKSPACE_NAME,
  serviceName: 'troubleshoot-odyssey',
});

console.log(JSON.stringify(result, null, 2));
if (!result.ok) process.exitCode = 1;
