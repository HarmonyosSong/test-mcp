/**
 * mock log-mcp（2026-12-10，A 方案精确回放，Task 3）。
 *
 * 评测 harness 用的 MCP streamable HTTP server：按 fixture 精确应答日志工具调用。
 * - tools/list：全量 LOG_MCP_TOOL_NAMES（14 个），inputSchema 原样服务 fixture.tool_schemas 快照（防漂移），
 *   缺快照的工具宽松 object 兜底；
 * - tools/call：两侧 args 先按 fixture.tool_schemas 的 default 规范化（补齐缺失键，Task 7 用户批准），
 *   再 fixtureMatchKey 精确命中 fidelity=full 条目 → 返回 result_text 原文；
 *   未命中/truncated/未记录工具 → 该工具对本机真 log-mcp 校准到的真实空/元数据响应形状（不编造、不代理真 server）；
 * - hits/misses 计数供 harness 观测回放覆盖率。
 *
 * 空形状校准留档（2026-12-10 对本机 127.0.0.1:8766/mcp 抓取）：
 * .superpowers/sdd/2026-12-10-eval-log-fixture-replay/real-empty-responses.json、
 * real-cloud-accounts-vendors.json、real-both-logs-cloud.json、real-tool-schemas.json。
 *
 * 形状取舍（详见 task-3-report.md）：
 * - 身份字段（service_id/time/topic/account/collection/region/vendor/page/size/permission）回显调用方自己的
 *   args 值，避免把校准用的 nonsense/真实 id 泄露给被测 agent；值全部来自调用方，无编造；
 * - count/query/cloud_count/cloud_search 的 start/end 是随时间窗变化的动态时间戳，无法诚实重算，模板中省略；
 *   elapsed_ms/latency_ms 等耗时字段保留校准时刻常量（无害计时噪声）；
 * - get_storage_type 对 nonsense serviceId 只能校准到「服务不存在」错误形状（真实服务无空结果），原样使用；
 * - 新录制保留明确失败标记。旧录制没有该标记，保持原文本响应。
 */
import { randomUUID } from 'node:crypto';
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';
import {
  CallToolRequestSchema,
  ErrorCode,
  ListToolsRequestSchema,
  McpError,
  isInitializeRequest,
  type CallToolResult,
  type ListToolsResult,
} from '@modelcontextprotocol/sdk/types.js';
import { LOG_MCP_TOOL_NAMES } from '../../runtime/src/model/metadata.js';
import { fixtureMatchKey, normalizeArgsWithDefaults, type LogFixtureEntry, type LogFixtureFile } from '../../runtime/src/eval-lab/log-fixtures.js';
import { classifyLogFixtureResult, emptyReplayDiagnostics, type LogFixtureReplayDiagnostics, type LogFixtureResultKind } from '../../runtime/src/eval-lab/log-fixture-audit.js';

/** 校准空形状模板：body=响应 JSON；pretty=真 server 成功响应 2 空格缩进/错误响应紧凑；echo=模板字段路径→args 键。 */
type EmptyShape = {
  isError?: boolean;
  pretty: boolean;
  body: Record<string, unknown>;
  echo?: Record<string, string>;
};

/**
 * 全量 14 工具空/元数据形状常量（校准原文；身份字段缺省值取真 server schema 默认）。
 * search_both_logs 有两个变体：不传 cloud（云侧 null）与传 cloud（双侧空结果），按 args.cloud 是否非空选择。
 */
const EMPTY_SHAPES: Record<string, EmptyShape> = {
  search_services: {
    pretty: true,
    body: { source: 'logcenter', result_type: 'not_found', services: [] },
  },
  list_services: {
    pretty: true,
    body: { source: 'logcenter', permission: 'authorized', page: 1, size: 20, total: 0, total_page: 0, count: 0, services: [] },
    echo: { permission: 'permission', page: 'page', size: 'size' },
  },
  get_fields: {
    pretty: true,
    body: { source: 'logcenter', service_id: 999999999, found: false, fields: [] },
    echo: { service_id: 'serviceId' },
  },
  get_storage_type: {
    isError: true,
    pretty: false,
    body: { error: { code: 'upstream', message: '服务不存在', upstream: { side: 'logcenter', service_id: 999999999, status: 200 } } },
    echo: { 'error.upstream.service_id': 'serviceId' },
  },
  count: {
    pretty: true,
    body: { source: 'logcenter', service_id: 999999999, time: '15m', total: 0 },
    echo: { service_id: 'serviceId', time: 'time' },
  },
  query: {
    pretty: true,
    body: { source: 'logcenter', service_id: 999999999, time: '15m', total: 0, page: 1, count: 0, logs: [] },
    echo: { service_id: 'serviceId', time: 'time', page: 'page' },
  },
  dsl_search: {
    pretty: true,
    body: { source: 'logcenter', service_id: 999999999, total: 0, took: null, count: 0, aggregations: null, hits: [] },
    echo: { service_id: 'serviceId' },
  },
  cloud_collections: {
    pretty: true,
    body: { source: 'cloud', vendor: 'aliyun', account: 'zzz-nonexistent-account', collections: [], total: 0 },
    echo: { vendor: 'vendor', account: 'account' },
  },
  cloud_topics: {
    pretty: true,
    body: { source: 'cloud', vendor: 'aliyun', account: 'zzz-nonexistent-account', topics: [], total: 0 },
    echo: { vendor: 'vendor', account: 'account' },
  },
  cloud_count: {
    pretty: true,
    body: { source: 'cloud', vendor: 'aliyun', account: '1743276692096170', collection: 'pysy-front-log', topic: '', region: 'cn-beijing', time: '15m', total: 0 },
    echo: { vendor: 'vendor', account: 'account', collection: 'collection', topic: 'topic', region: 'region', time: 'time' },
  },
  cloud_search: {
    pretty: true,
    body: { source: 'cloud', vendor: 'aliyun', account: '1743276692096170', collection: 'pysy-front-log', topic: '', region: 'cn-beijing', time: '15m', total: 0, progress: 'Complete', elapsed_ms: 6, count: 0, logs: [] },
    echo: { vendor: 'vendor', account: 'account', collection: 'collection', topic: 'topic', region: 'region', time: 'time' },
  },
  cloud_probe: {
    pretty: true,
    body: { source: 'cloud', accessible: false, vendor: 'aliyun', region: 'zzz-nonexistent-region', account: 'zzz-nonexistent-account', collection: 'zzz-nonexistent-collection', latency_ms: 111, topics: [] },
    echo: { vendor: 'vendor', region: 'region', account: 'account', collection: 'collection' },
  },
  search_both_logs: {
    pretty: true,
    body: {
      logcenter: { scanned_services: 0, matched_services: 0, results: [], elapsed_ms: 199, partial_failures: [], truncated: { services_skipped: 0, topics_skipped: 0, logs_omitted: 0 } },
      cloud: null,
      partial_failures: [],
      truncated: { services_skipped: 0, topics_skipped: 0 },
    },
  },
  search_both_logs__cloud: {
    pretty: true,
    body: {
      logcenter: { scanned_services: 0, matched_services: 0, results: [], elapsed_ms: 213, truncated: { services_skipped: 0, topics_skipped: 0, logs_omitted: 0 } },
      cloud: { scanned_topics: 13, matched_topics: 0, results: [], elapsed_ms: 667, truncated: { services_skipped: 0, topics_skipped: 0, logs_omitted: 0 } },
      partial_failures: [],
      truncated: { services_skipped: 0, topics_skipped: 0, logs_omitted: 0 },
    },
  },
};

/**
 * cloud_accounts 校准元数据（2026-12-10 真 server 返回 57 个账号，全部 aliyun/RAM_ROLE_ARN 且
 * created_at==updated_at，故无损压缩为 [account, 时间戳] 元组；渲染时展开回原形状）。
 */
const CLOUD_ACCOUNTS: Array<[string, string]> = [
  ['1641920444274528', '2026-04-08 22:28:13'],
  ['1881829774024060', '2026-04-07 22:08:45'],
  ['1609148859775664', '2026-04-07 22:08:45'],
  ['1693222266410707', '2026-04-07 22:08:45'],
  ['1711596579620937', '2026-04-07 22:08:45'],
  ['1718404605290419', '2026-04-07 22:08:45'],
  ['1743276692096170', '2026-04-07 22:08:45'],
  ['1763527440781178', '2026-04-07 22:08:45'],
  ['1778448539042423', '2026-04-07 22:08:45'],
  ['1789483002118738', '2026-04-07 22:08:45'],
  ['1796066747675887', '2026-04-07 22:08:45'],
  ['1834876049140218', '2026-04-07 22:08:45'],
  ['1839696945944007', '2026-04-07 22:08:45'],
  ['1856624942091778', '2026-04-07 22:08:45'],
  ['1871024103532774', '2026-04-07 22:08:45'],
  ['1596415028199842', '2026-04-07 22:08:45'],
  ['1883283510855939', '2026-04-07 22:08:45'],
  ['1889489225362831', '2026-04-07 22:08:45'],
  ['189611', '2026-04-07 22:08:45'],
  ['1904134630232987', '2026-04-07 22:08:45'],
  ['1906242202005306', '2026-04-07 22:08:45'],
  ['1913619526395357', '2026-04-07 22:08:45'],
  ['1950970952463942', '2026-04-07 22:08:45'],
  ['1973017082541513', '2026-04-07 22:08:45'],
  ['1985363552075459', '2026-04-07 22:08:45'],
  ['1986865899881981', '2026-04-07 22:08:45'],
  ['1994018272110342', '2026-04-07 22:08:45'],
  ['30899295', '2026-04-07 22:08:45'],
  ['5936554285533047', '2026-04-07 22:08:45'],
  ['1404866381295785', '2026-04-07 22:08:45'],
  ['1031730758708650', '2026-04-07 22:08:45'],
  ['1115706589644098', '2026-04-07 22:08:45'],
  ['1170799224947364', '2026-04-07 22:08:45'],
  ['1207144154015697', '2026-04-07 22:08:45'],
  ['1236178664732641', '2026-04-07 22:08:45'],
  ['1242734850859294', '2026-04-07 22:08:45'],
  ['1290095572446011', '2026-04-07 22:08:45'],
  ['1304744614550491', '2026-04-07 22:08:45'],
  ['1308178652137679', '2026-04-07 22:08:45'],
  ['1327077943167609', '2026-04-07 22:08:45'],
  ['1366194703743174', '2026-04-07 22:08:45'],
  ['1397365719442412', '2026-04-07 22:08:45'],
  ['1397603990073586', '2026-04-07 22:08:45'],
  ['1018799414449854', '2026-04-07 22:08:45'],
  ['1430616864573479', '2026-04-07 22:08:45'],
  ['1452886459974240', '2026-04-07 22:08:45'],
  ['1496604662510508', '2026-04-07 22:08:45'],
  ['1535944613221506', '2026-04-07 22:08:45'],
  ['1536493678492993', '2026-04-07 22:08:45'],
  ['1536727243942967', '2026-04-07 22:08:45'],
  ['1539464322482758', '2026-04-07 22:08:45'],
  ['1542814655474614', '2026-04-07 22:08:45'],
  ['1557526881685540', '2026-04-07 22:08:45'],
  ['1559504487042254', '2026-04-07 22:08:45'],
  ['1577585609065470', '2026-04-07 22:08:45'],
  ['1592371046401662', '2026-04-07 22:08:45'],
  ['1592956892966780', '2026-04-07 22:08:45'],
];

/** 按点路径写入嵌套字段（仅用于 echo 的 error.upstream.service_id 一类路径）。 */
function setPath(target: Record<string, unknown>, path: string, value: unknown): void {
  const parts = path.split('.');
  let cursor = target;
  for (const part of parts.slice(0, -1)) {
    cursor = cursor[part] as Record<string, unknown>;
  }
  cursor[parts[parts.length - 1]!] = value;
}

/** cloud_accounts 特殊：默认 vendor 返回校准元数据；其他 vendor 返回校准 bad_request 错误（消息插值 vendor）。 */
function renderCloudAccounts(args: Record<string, unknown>): CallToolResult {
  const vendor = typeof args.vendor === 'string' ? args.vendor : 'aliyun';
  if (vendor === 'aliyun') {
    const body = {
      source: 'cloud',
      vendor: 'aliyun',
      accounts: CLOUD_ACCOUNTS.map(([account, timestamp]) => ({
        account,
        vendor: 'aliyun',
        auth_mode: 'RAM_ROLE_ARN',
        created_at: timestamp,
        updated_at: timestamp,
      })),
      total: CLOUD_ACCOUNTS.length,
    };
    return { content: [{ type: 'text', text: JSON.stringify(body, null, 2) }] };
  }
  const body = { error: { code: 'bad_request', message: `当前仅支持阿里云 SLS，vendor=${vendor} 不支持` } };
  return { content: [{ type: 'text', text: JSON.stringify(body) }], isError: true };
}

/** 渲染 miss 空形状：克隆校准模板 → 用调用方 args 回显身份字段 → 按真 server 格式序列化。 */
function renderEmptyShape(tool: string, args: Record<string, unknown>): CallToolResult {
  if (tool === 'cloud_accounts') return renderCloudAccounts(args);
  const key = tool === 'search_both_logs' && args.cloud !== undefined && args.cloud !== null
    ? 'search_both_logs__cloud'
    : tool;
  const shape = EMPTY_SHAPES[key];
  // 14 工具面之外理论上不会走到这里（handleCall 已拦截）；兜底通用空文本。
  if (!shape) return { content: [{ type: 'text', text: '无命中' }] };
  const body = structuredClone(shape.body);
  for (const [fieldPath, argKey] of Object.entries(shape.echo ?? {})) {
    if (args[argKey] !== undefined) setPath(body, fieldPath, args[argKey]);
  }
  const text = shape.pretty ? JSON.stringify(body, null, 2) : JSON.stringify(body);
  return { content: [{ type: 'text', text }], ...(shape.isError ? { isError: true } : {}) };
}

/** inputSchema：fixture 快照原样服务；缺快照宽松 object 兜底。 */
function schemaOf(fixture: LogFixtureFile, name: string): ListToolsResult['tools'][number]['inputSchema'] {
  const snapshot = fixture.tool_schemas[name];
  if (snapshot !== null && typeof snapshot === 'object') {
    return snapshot as ListToolsResult['tools'][number]['inputSchema'];
  }
  return { type: 'object', additionalProperties: true };
}

/** 读 POST body 并解析 JSON（失败 reject，由调用方回 400）。 */
function readJsonBody(req: IncomingMessage): Promise<unknown> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    req.on('data', (chunk: Buffer) => chunks.push(chunk));
    req.on('end', () => {
      try {
        resolve(JSON.parse(Buffer.concat(chunks).toString('utf8')));
      } catch (err) {
        reject(err);
      }
    });
    req.on('error', reject);
  });
}

/** JSON-RPC 错误应答（会话缺失/坏 body 等 HTTP 层拒绝）。 */
function sendJsonError(res: ServerResponse, status: number, message: string): void {
  res.writeHead(status, { 'Content-Type': 'application/json' });
  res.end(JSON.stringify({ jsonrpc: '2.0', error: { code: -32000, message }, id: null }));
}

/**
 * 启动 mock log-mcp。ephemeral 端口（options.port 缺省 0），仅绑定 127.0.0.1。
 * 有状态 streamable HTTP：initialize 建会话（mcp-session-id），每会话独立 McpServer，
 * fixture 索引与 hits/misses 计数跨会话共享。
 */
export async function startLogMock(fixture: LogFixtureFile, options?: { port?: number }): Promise<{
  url: string;
  close(): Promise<void>;
  stats(): { hits: number; misses: number };
  diagnostics(): LogFixtureReplayDiagnostics;
}> {
  // 回放索引：fixtureMatchKey → 条目。键用规范化后 args 计算（Task 7：按 tool_schemas default
  // 补齐缺失键，弥合跨模型 args 形态差异）；条目存储的 args 保持原样，命中仍返回 result_text 原文。
  // 同规范化键合并策略镜像捕获去重（T8 Minor）：已有 truncated 而新条 full → 替换；
  // 其余（都 full/都 truncated/新条更差）保持首条——旧 fixture（T7 前按原始键去重）可能存同键多条。
  const index = new Map<string, LogFixtureEntry>();
  for (const entry of fixture.entries) {
    const normalized = normalizeArgsWithDefaults(entry.args, fixture.tool_schemas[entry.tool]);
    const key = fixtureMatchKey(entry.tool, normalized);
    const existing = index.get(key);
    if (!existing || (existing.fidelity === 'truncated' && entry.fidelity === 'full')) {
      index.set(key, entry);
    }
  }
  const toolSet = new Set<string>(LOG_MCP_TOOL_NAMES);
  const fixtureTools = new Set(fixture.entries.map((entry) => entry.tool));
  let hits = 0;
  let misses = 0;
  const { hit_kinds: hitKinds, miss_kinds: missKinds } = emptyReplayDiagnostics();
  const kinds = new WeakMap<LogFixtureEntry, LogFixtureResultKind>();

  const listToolsResult: ListToolsResult = {
    tools: LOG_MCP_TOOL_NAMES.map((name) => ({ name, inputSchema: schemaOf(fixture, name) })),
  };

  /** tools/call 核心：full 精确命中返回原文；其余按校准空形状应答并计 miss。
   * 匹配前 incoming args 与索引两侧同口径规范化（Task 7：按 schema default 补齐缺失键，
   * 显式值含显式 null 不覆盖，显式非默认值照样 miss）；miss 空形状仍回显调用方原始 args。 */
  function handleCall(name: string, args: Record<string, unknown>): CallToolResult {
    if (!toolSet.has(name)) {
      misses++;
      missKinds.unrecorded_tool++;
      throw new McpError(ErrorCode.InvalidParams, `未知工具：${name}`);
    }
    const normalized = normalizeArgsWithDefaults(args, fixture.tool_schemas[name]);
    const entry = index.get(fixtureMatchKey(name, normalized));
    if (entry && entry.fidelity === 'full') {
      hits++;
      let kind = kinds.get(entry);
      if (!kind) {
        // Diagnostics must never interrupt replay of a valid recorded string.
        try { kind = entry.is_error ? 'incomplete' : classifyLogFixtureResult(name, entry.result_text, normalized); }
        catch { kind = 'unknown'; }
        kinds.set(entry, kind);
      }
      hitKinds[kind]++;
      return { content: [{ type: 'text', text: entry.result_text }], ...(entry.is_error ? { isError: true } : {}) };
    }
    misses++;
    if (entry?.fidelity === 'truncated') missKinds.truncated_entry++;
    else if (fixtureTools.has(name)) missKinds.unrecorded_query++;
    else missKinds.unrecorded_tool++;
    return renderEmptyShape(name, args);
  }

  /** 每会话一个 McpServer（SDK Protocol 单 transport）；fixture schema 是原始 JSON Schema 而非 Zod shape，
   * 故经底层 Server 覆写 ListTools/CallTool handler 原样服务。 */
  function newSessionServer(): McpServer {
    const mcp = new McpServer({ name: 'eval-log-mock', version: '0.1.0' }, { capabilities: { tools: {} } });
    mcp.server.setRequestHandler(ListToolsRequestSchema, async () => listToolsResult);
    mcp.server.setRequestHandler(CallToolRequestSchema, async (request) => {
      return handleCall(request.params.name, (request.params.arguments ?? {}) as Record<string, unknown>);
    });
    return mcp;
  }

  const sessions = new Map<string, StreamableHTTPServerTransport>();
  const httpServer = createServer((req, res) => {
    void (async () => {
      try {
        const pathname = new URL(req.url ?? '/', 'http://127.0.0.1').pathname;
        if (pathname !== '/mcp') {
          res.writeHead(404).end();
          return;
        }
        const sessionId = req.headers['mcp-session-id'] as string | undefined;
        if (req.method === 'POST') {
          let body: unknown;
          try {
            body = await readJsonBody(req);
          } catch {
            sendJsonError(res, 400, '请求 body 不是合法 JSON');
            return;
          }
          let transport = sessionId !== undefined ? sessions.get(sessionId) : undefined;
          if (!transport && sessionId === undefined && isInitializeRequest(body)) {
            // 新会话：initialize 请求无会话头，建 transport + 会话级 server。
            const created = new StreamableHTTPServerTransport({
              sessionIdGenerator: () => randomUUID(),
              onsessioninitialized: (sid) => {
                sessions.set(sid, created);
              },
            });
            created.onclose = () => {
              if (created.sessionId !== undefined) sessions.delete(created.sessionId);
            };
            await newSessionServer().connect(created);
            transport = created;
          }
          if (!transport) {
            // MCP 规范：未知/缺失会话回 404，客户端据此重新 initialize（400 不会触发重初始化）。
            sendJsonError(res, 404, '无效或缺失的会话（需先 initialize）');
            return;
          }
          await transport.handleRequest(req, res, body);
          return;
        }
        if (req.method === 'GET' || req.method === 'DELETE') {
          const transport = sessionId !== undefined ? sessions.get(sessionId) : undefined;
          if (!transport) {
            // 同上：GET/DELETE 带未知会话 ID 也回 404（MCP 规范触发客户端重初始化）。
            sendJsonError(res, 404, '缺失或未知的会话 ID');
            return;
          }
          await transport.handleRequest(req, res);
          return;
        }
        res.writeHead(405).end();
      } catch (err) {
        if (!res.headersSent) sendJsonError(res, 500, String(err));
        else res.end();
      }
    })();
  });

  await new Promise<void>((resolve, reject) => {
    httpServer.once('error', reject);
    httpServer.listen(options?.port ?? 0, '127.0.0.1', () => resolve());
  });
  const address = httpServer.address() as AddressInfo;

  return {
    url: `http://127.0.0.1:${address.port}/mcp`,
    async close(): Promise<void> {
      // 先关各会话 transport（触发 onclose 清理），再关 HTTP server 并断开残留 keep-alive 连接。
      for (const transport of [...sessions.values()]) {
        await transport.close().catch(() => undefined);
      }
      sessions.clear();
      await new Promise<void>((resolve) => {
        httpServer.close(() => resolve());
        httpServer.closeAllConnections();
      });
    },
    stats(): { hits: number; misses: number } {
      return { hits, misses };
    },
    diagnostics(): LogFixtureReplayDiagnostics {
      return { hit_kinds: { ...hitKinds }, miss_kinds: { ...missKinds } };
    },
  };
}
