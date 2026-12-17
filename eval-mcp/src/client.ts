/**
 * eval-lab HTTP 客户端（薄包）：只负责拼路径、带 Bearer/If-Match 头、透传响应与错误消息，
 * 不含任何业务逻辑（校验/判定全部在服务端）。
 *
 * baseUrl 含 origin + appPrefix（如 https://host/xesapp-agent），本模块拼 /api/eval-lab/*。
 */

export type EvalClientConfig = {
  baseUrl: string;
  token: string;
  /** 可注入的 fetch 实现（测试用假响应，不触网）。 */
  fetcher?: typeof fetch;
};

/** 题目 body：客户端不复制服务端 schema，字段原样透传，由服务端校验。 */
export type EvalCaseBody = { id?: string; [key: string]: unknown };

export type StartRunInput = { dataset?: string; case_id?: string; repeat?: number };

/**
 * 携带 HTTP status 的错误：消息文本与既有透传完全一致（T9 契约不变），
 * status 供调用方做失败分流（如 autoDraft：400 校验类永久失败隔离，其余瞬时失败重试）。
 */
export class EvalHttpError extends Error {
  constructor(message: string, readonly status: number) {
    super(message);
    this.name = 'EvalHttpError';
  }
}

/** badcase 清单条目（形状对齐服务端 extractBadcases；question 是 500 字符展示截断值，全文走 getBadcase）。 */
export type BadcaseSummary = {
  suggested_case_id?: string;
  message_id?: string;
  conversation_id: string;
  title: string;
  question: string;
  verdict: 'failed' | 'vague';
  feedback_at: string;
  feedback_by: string | null;
  updated_at: string;
};

/** badcase 详情（形状对齐服务端 badcaseDetailOf）：题干全文不截断 + 完整排查链路。 */
export type BadcaseDetail = {
  message_id?: string;
  actual_cause?: string;
  conversation_id: string;
  question: string;
  verdict: 'failed' | 'vague';
  feedback_at: string;
  trace: string[];
};

export type EvalClient = {
  listDatasets(): Promise<unknown>;
  listCases(file: string): Promise<{ cases: Array<{ id: string; [key: string]: unknown }>; skipped: unknown; etag?: string }>;
  getCase(file: string, id: string): Promise<{ case: unknown; etag?: string }>;
  upsertCase(file: string, caseBody: EvalCaseBody, ifMatch?: string): Promise<unknown>;
  deleteCase(file: string, id: string, ifMatch?: string): Promise<unknown>;
  startRun(input: StartRunInput): Promise<unknown>;
  getRun(id: string): Promise<unknown>;
  cancelRun(id: string): Promise<unknown>;
  getReport(id: string): Promise<unknown>;
  listBadcases(scope?: 'turn'): Promise<BadcaseSummary[]>;
  getBadcase(conversationId: string, messageId?: string): Promise<BadcaseDetail>;
  captureLogFixtures(file: string, caseId: string, conversationId: string, messageId?: string): Promise<unknown>;
};

export function createEvalClient(config: EvalClientConfig): EvalClient {
  if (!config.baseUrl || !config.baseUrl.trim()) {
    throw new Error('缺少配置：baseUrl（环境变量 EVAL_REMOTE_BASE_URL）');
  }
  if (!config.token || !config.token.trim()) {
    throw new Error('缺少配置：token（环境变量 EVAL_SERVICE_TOKEN）');
  }
  const fetcher = config.fetcher ?? fetch;
  const base = `${config.baseUrl.replace(/\/+$/, '')}/api/eval-lab`;

  /** 统一请求：Bearer 必带；body/If-Match 按需；非 2xx 透传服务端 {error} 消息。 */
  async function request(
    method: string,
    path: string,
    options: { body?: unknown; ifMatch?: string } = {},
  ): Promise<{ data: unknown; etag?: string }> {
    const headers: Record<string, string> = { Authorization: `Bearer ${config.token}` };
    if (options.body !== undefined) headers['Content-Type'] = 'application/json';
    if (options.ifMatch !== undefined) headers['If-Match'] = options.ifMatch;
    const response = await fetcher(`${base}${path}`, {
      method,
      headers,
      body: options.body === undefined ? undefined : JSON.stringify(options.body),
    });
    const text = await response.text();
    let data: unknown = null;
    if (text) {
      try {
        data = JSON.parse(text);
      } catch {
        data = null;
      }
    }
    if (!response.ok) {
      const message = (data as { error?: string } | null)?.error;
      throw new EvalHttpError(message ?? `HTTP ${response.status}`, response.status);
    }
    return { data, etag: response.headers.get('ETag') ?? undefined };
  }

  const enc = encodeURIComponent;

  const listCases: EvalClient['listCases'] = async (file) => {
    const { data, etag } = await request('GET', `/datasets/${enc(file)}/cases`);
    const body = data as { cases: Array<{ id: string }>; skipped: unknown };
    return { cases: body.cases, skipped: body.skipped, etag };
  };

  return {
    async listDatasets() {
      return (await request('GET', '/datasets')).data;
    },

    listCases,

    async getCase(file, id) {
      const { cases, skipped, etag } = await listCases(file);
      const found = cases.find((item) => item.id === id);
      if (!found && Array.isArray(skipped) && skipped.some(item => item?.id === id)) {
        const result = await request('GET', `/datasets/${enc(file)}/cases/${enc(id)}`);
        return { case: (result.data as { case: unknown }).case, etag: result.etag };
      }
      if (!found) throw new Error(`题目不存在：${id}（${file}）`);
      return { case: found, etag };
    },

    async upsertCase(file, caseBody, ifMatch) {
      if (ifMatch !== undefined) {
        // 带乐观锁更新走 PUT /cases/:id（id 取自题目 body）。
        if (!caseBody.id) throw new Error('带 If-Match 更新时 case.id 必填');
        return (await request('PUT', `/datasets/${enc(file)}/cases/${enc(caseBody.id)}`, { body: caseBody, ifMatch })).data;
      }
      // 无锁写入走 POST 仅新建（id 已存在服务端返回 409，不做 upsert）；更新须带 If-Match 走 PUT。
      return (await request('POST', `/datasets/${enc(file)}/cases`, { body: caseBody })).data;
    },

    async deleteCase(file, id, ifMatch) {
      return (await request('DELETE', `/datasets/${enc(file)}/cases/${enc(id)}`, { ifMatch })).data;
    },

    async startRun(input) {
      return (await request('POST', '/runs', { body: input })).data;
    },

    async getRun(id) {
      return (await request('GET', `/runs/${enc(id)}`)).data;
    },

    async cancelRun(id) {
      return (await request('POST', `/runs/${enc(id)}/cancel`)).data;
    },

    async getReport(id) {
      // 报告随 run 详情端点返回（{run, aggregate, attempts}），无独立报告端点。
      return (await request('GET', `/runs/${enc(id)}`)).data;
    },

    async listBadcases(scope) {
      // 解包 {badcases}：直接返回清单数组（question 为 500 展示截断值）。
      const { data } = await request('GET', scope === 'turn' ? '/badcases?scope=turn' : '/badcases');
      return (data as { badcases: BadcaseSummary[] }).badcases;
    },

    async getBadcase(conversationId, messageId) {
      // 解包 {badcase}：详情全文题干 + trace（自动草稿必须走此端点，不得用清单展示值）。
      const query = messageId === undefined ? '' : `?message_id=${enc(messageId)}`;
      const { data } = await request('GET', `/badcases/${enc(conversationId)}${query}`);
      return (data as { badcase: BadcaseDetail }).badcase;
    },

    async captureLogFixtures(file, caseId, conversationId, messageId) {
      // 捕获源会话日志工具观测为题目 fixture（精确回放）：题目须已存在，服务端校验并透传错误。
      return (await request('POST', `/datasets/${enc(file)}/cases/${enc(caseId)}/capture-log-fixtures`, {
        body: { conversation_id: conversationId, message_id: messageId },
      })).data;
    },
  };
}
