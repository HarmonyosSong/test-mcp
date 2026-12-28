import { CODE_INDEX_MCP_TOOL_NAMES } from '../model/metadata.js';
import { EmptySearchCoverage, lastSearchPage, nextEmptyWindow, searchHint, type SourceSearchPage } from './source-search.js';
import { sourceReadHint } from './source-read.js';
import { projectLogResult, unwrapLogResult } from './log-projection.js';
import type { ObservationRegistry } from './observations.js';

/**
 * RoundGuard：去编排化后的工具护栏（替代 withToolBudget 的 ToolBudget 编排）。
 *
 * 保留的护栏（资源与防呆，不指挥流程）：
 * - 独立读取有界并发，状态变更按提交顺序独占执行；
 * - 调用/失败硬上限（防烧钱兜底）；
 * - 同签名失败禁原样重试（transient 允许一次），签名前剔除值为 null 的 nullish 参数（等价省略后取默认）；
 * - 可复用结果缓存（签名 + 注册表存在性校验）；
 * - 完整空搜短路：同一源码路由 + query + file_glob 已完整扫描为 0 命中后，
 *   再次不带 cursor 发起同范围搜索（含换 limit）直接复用空结果，不再重复全仓扫描。
 *
 * 从编排改为软提醒的：
 * - 连续无进展不再硬阻断进 finalize 阶段；达到阈值时在工具结果里附提醒文本，
 *   由模型自主决定调整方向、追问用户或收尾。
 *
 * 新增：
 * - 软时限：到期后所有工具调用被拒绝并提示收尾（compass ExecutionBudget 思想），
 *   由调用方在收尾窗后硬 abort 兜底。
 *
 * 删除的编排：finalize 阶段切换、submit 专属豁免与报告尝试计数。
 */

const SEARCH_TOOLS = new Set(['search_project_text', 'search_code_symbols', 'search_code_index']);
const CODE_NAVIGATION_TOOLS = new Set<string>(CODE_INDEX_MCP_TOOL_NAMES);
const DEFAULT_TOOL_ARGS: Record<string, Record<string, unknown>> = {
  search_project_text: { file_glob: '**/*', limit: 10, cursor: null, target: 'incident' },
  search_code_symbols: { file_pattern: '**/*', limit: 20, target: 'incident' },
  search_code_index: { limit: 10 },
  get_code_outline: { limit: 100, target: 'incident' },
  trace_code_path: { direction: 'inbound', depth: 1, expand_components: false, limit: 20, target: 'incident' },
  read_project_file: { start_line: 1, end_line: 200, max_chars: 6000, target: 'incident' },
  list_project_files: { pattern: '**/*', limit: 100, target: 'incident' },
  load_business_context: { target: 'incident' },
};
const REUSABLE_TOOLS = new Set([
  'load_skill',
  'read_project_file',
  'search_project_text',
  'search_code_symbols',
  'search_code_index',
  'get_code_outline',
  'trace_code_path',
  'list_project_files',
  'load_business_context',
  'parse_hilog',
]);

// Read-only calls that do not depend on one another may overlap. Everything else
// remains exclusive because it can change bindings, session state, or round state.
const PARALLEL_READ_TOOLS: Record<string, ReadonlySet<string>> = {
  log: new Set(['search_both_logs', 'query', 'cloud_search']),
  repository: new Set([
    'read_project_file', 'search_project_text', 'list_project_files', 'search_code_symbols',
    'search_code_index', 'get_code_outline', 'trace_code_path', 'load_business_context',
  ]),
};

export const READ_CONCURRENCY = 4;

type DispatchWaiter = { kind: 'read' | 'exclusive'; resolve: () => void };

const NO_PROGRESS_REMINDER =
  '近期多次调用未取得新的有效信息（含重复命中或全仓空结果）。请立即停止继续换关键词、加引号、改 file_glob 或换 target 重搜同一目标：' +
  '直接基于已读到的源码证据收尾回答，并在缺口中写明当前快照未检索到的环节（例如某事件订阅方或调用方不在当前挂载仓内）。' +
  '若工具返回 soft_closed 或预算已耗尽，严禁再调用任何工具。';

const SOFT_DEADLINE_MESSAGE =
  '本轮已到收尾时间，工具已关闭。请立即用已有证据给出当前结论，明确证据缺口和未完成事项；不得承诺稍后执行。';

function stableValue(value: unknown): unknown {
  if (value === undefined) return ['undefined'];
  if (value === null) return ['null'];
  if (Array.isArray(value)) return ['array', ...value.map(stableValue)];
  if (typeof value === 'object')
    return [
      'object',
      ...Object.entries(value)
        .sort(([left], [right]) => left.localeCompare(right))
        .map(([key, item]) => [key, stableValue(item)]),
    ];
  if (typeof value === 'number' && !Number.isFinite(value)) return ['number', String(value)];
  return [typeof value, value];
}

function withoutNullArgs(args: Record<string, unknown>): Record<string, unknown> {
  return Object.fromEntries(Object.entries(args).filter(([, value]) => value !== null));
}

function stableSignature(server: string, name: string, args: Record<string, unknown>): string {
  return JSON.stringify([server, name, stableValue({ ...(DEFAULT_TOOL_ARGS[name] ?? {}), ...withoutNullArgs(args) })]);
}

function emptySearchScopeKey(routeKey: string, args: Record<string, unknown>): string {
  return JSON.stringify([routeKey, args.query ?? '', args.file_glob ?? '**/*']);
}

function transientFailure(error: unknown): boolean {
  if (typeof error === 'object' && error !== null && 'transient' in error && error.transient === true) return true;
  if (typeof error === 'object' && error !== null && 'error' in error) {
    const nested = (error as { error: unknown }).error;
    if (
      typeof nested === 'object' && nested !== null && 'data' in nested &&
      typeof (nested as { data: unknown }).data === 'object' && (nested as { data: unknown }).data !== null &&
      'transient' in ((nested as { data: object }).data as object) &&
      ((nested as { data: { transient?: unknown } }).data).transient === true
    ) return true;
  }
  try {
    const parsed = JSON.parse(String(error));
    return typeof parsed === 'object' && parsed !== null && parsed.transient === true;
  } catch {
    return false;
  }
}

function resultFingerprint(name: string, result: unknown): string {
  return `${name}:${JSON.stringify(stableValue(result))}`;
}

function isToolResultError(result: unknown): boolean {
  return (
    typeof result === 'object' && result !== null &&
    (('error' in result && (result as { error: unknown }).error === true) ||
      ('isError' in result && (result as { isError: unknown }).isError === true))
  );
}

function navigationResultKeys(value: unknown, prefix = ''): Set<string> | null {
  if (typeof value !== 'object' || value === null) return null;
  const record = value as Record<string, unknown>;
  const location = `${prefix}:${record.file ?? ''}:${record.qn_prefix ?? ''}`;
  const keys = new Set<string>();
  let recognized = false;
  if (Array.isArray(record.rows)) {
    recognized = true;
    const columns = Array.isArray(record.cols) ? record.cols : [];
    const identityColumns = columns.flatMap((column, index) =>
      ['qn', 'name', 'file', 'lines'].includes(String(column)) ? [index] : []);
    for (const row of record.rows) {
      const identity = Array.isArray(row) && identityColumns.length
        ? identityColumns.map((index) => row[index])
        : row;
      keys.add(`${location}:${JSON.stringify(stableValue(identity))}`);
    }
  }
  // Count positions, never cursors. Outbound path points to the declaration,
  // whereas call_line and call_byte_column belong to the caller.
  if (Array.isArray(record.callees)) {
    for (const row of record.callees) {
      if (typeof row?.caller_path==='string' && typeof row.qualified_name==='string' &&
          Number.isSafeInteger(row.call_line) && row.call_line>0) {
        const extra = Array.isArray(row.additional_sites) ? row.additional_sites.slice(0,5) : [];
        for (const site of [row,...extra]) {
          if (!Number.isSafeInteger(site?.call_line) || site.call_line<=0) continue;
          keys.add(JSON.stringify([location,record.function,row.caller_path,row.qualified_name,site.call_line,
            Number.isSafeInteger(site.call_byte_column) && site.call_byte_column>0 ? site.call_byte_column : null]));
        }
      }
    }
  }
  if (Array.isArray(record.locations)) {
    recognized = true;
    for (const row of record.locations) {
      if (typeof row?.path==='string' && Number.isSafeInteger(row.call_line) && row.call_line>0) {
        keys.add(JSON.stringify([location,record.target??record.function,row.path,row.call_line,
          Number.isSafeInteger(row.call_byte_column) && row.call_byte_column>0 ? row.call_byte_column : null]));
      }
    }
  }
  for (const field of ['navigation', 'groups', 'callers', 'callees', 'semantic',
      'import_navigation','receiver_navigation','method_navigation']) {
    if (!(field in record)) continue;
    const children = Array.isArray(record[field]) ? record[field] : [record[field]];
    if (Array.isArray(record[field])) recognized = true;
    for (const child of children) {
      const childKeys = navigationResultKeys(child, `${location}:${field}`);
      if (childKeys === null) continue;
      recognized = true;
      for (const key of childKeys) keys.add(key);
    }
  }
  return recognized ? keys : null;
}

function searchResultKeys(result: unknown): Set<string> {
  const outer = typeof result === 'object' && result !== null && 'result' in result
    ? (result as { result: unknown }).result
    : result;
  const payload = typeof outer === 'object' && outer !== null && 'matches' in outer
    ? (outer as { matches: unknown }).matches
    : outer;
  if (!Array.isArray(payload)) return new Set();
  return new Set(
    payload.map((item) => {
      if (typeof item !== 'object' || item === null) return String(item);
      if ('path' in item)
        return `${String((item as { path: unknown }).path)}:${'line' in item ? String((item as { line: unknown }).line) : ''}`;
      if ('name' in item) return String((item as { name: unknown }).name);
      return JSON.stringify(item);
    }),
  );
}

function truncate(value: unknown, limit = 800): string {
  const text = typeof value === 'string' ? value : (JSON.stringify(value) ?? String(value));
  return text.length <= limit ? text : `${text.slice(0, limit - 1)}…`;
}

export type RoundGuardStats = {
  attempts: number;
  failures: number;
  blocked: number;
  cacheHits: number;
  coalescedReads: number;
  peakReads: number;
  nudges: number;
  softClosed: boolean;
};

export class RoundGuard {
  readonly stats: RoundGuardStats = {
    attempts: 0,
    failures: 0,
    blocked: 0,
    cacheHits: 0,
    coalescedReads: 0,
    peakReads: 0,
    nudges: 0,
    softClosed: false,
  };

  private readonly searchCoverage = new EmptySearchCoverage();
  readonly emptySearches = this.searchCoverage.routes;
  private readonly completedEmptySearches = new Map<string, number>();
  private readonly pendingEmptyCursors = new Set<string>();
  private readonly cache = new Map<string, unknown>();
  private readonly failedSignatures = new Map<string, boolean>();
  private readonly resultSignatures = new Set<string>();
  private readonly searchSeen = new Map<string, Set<string>>();
  private readonly dispatchWaiters: DispatchWaiter[] = [];
  private activeReads = 0;
  private activeExclusive = false;
  private executingReads = 0;
  private readBatch = new Map<string, Promise<unknown>>();
  private consecutiveNoProgress = 0;

  constructor(
    private readonly options: {
      observations: ObservationRegistry;
      onObservation?: (id: string) => void;
      onLogFailure?: (name: string, args: Record<string, unknown>) => void;
      onRawResult?: (name: string, args: Record<string, unknown>, result: unknown) => void;
      softDeadlineAt?: number | null;
      callLimit?: number;
      failureLimit?: number;
      noProgressNudgeAt?: number;
    },
  ) {}

  private get softDeadlineAt(): number | null {
    return this.options.softDeadlineAt ?? null;
  }

  private get callLimit(): number {
    return this.options.callLimit ?? 120;
  }

  private get failureLimit(): number {
    return this.options.failureLimit ?? 40;
  }

  get stalled(): boolean {
    return this.consecutiveNoProgress >= this.noProgressNudgeAt;
  }

  private get noProgressNudgeAt(): number {
    return this.options.noProgressNudgeAt ?? 4;
  }

  /** 软时限到期：调用方据此切换系统提示，要求模型直接收尾。 */
  get pastSoftDeadline(): boolean {
    return this.softDeadlineAt !== null && Date.now() >= this.softDeadlineAt;
  }

  get remainingCalls(): number {
    if (this.pastSoftDeadline || this.stats.failures >= this.failureLimit) return 0;
    return Math.max(0, this.callLimit - this.stats.attempts);
  }

  wrap<T extends { execute?: (...args: any[]) => any }>(tool: T, server: string, name: string): T {
    if (!tool.execute) return tool;
    const execute = tool.execute;
    const guard = this;
    return {
      ...tool,
      execute: async (args: Record<string, unknown>, context: unknown) => {
        // 模型输出的工具参数 JSON 解析失败时，mastra 流层会把 args 置为 undefined
        // （见其 "Error converting tool call input to JSON" 日志）。给模型返回可操作
        // 的明确提示让它重新生成参数，而不是让裸 Error 在深处炸成 {"name":"Error"}。
        // 此拦截不进调度、不计失败——非法参数不是一次真实调用。
        if (args === undefined || args === null || typeof args !== 'object' || Array.isArray(args)) {
          return {
            error: true,
            retryable: true,
            invalid_arguments: true,
            message: `工具 ${name} 收到的参数不是合法 JSON 对象（空或被截断）。请重新生成完整合法的 JSON 参数后再调用本工具，字段要求见工具描述。`,
          };
        }
        const operation = () => guard.dispatchGuarded(execute, server, name, args, context);
        if (!PARALLEL_READ_TOOLS[server]?.has(name)) {
          // Each mutation starts a new group, even while the mutation is queued.
          // Resolve the actual source route only after admission to that group.
          guard.readBatch = new Map();
          return guard.schedule('exclusive', operation);
        }
        const batch = guard.readBatch;
        const key = stableSignature(server, name, args);
        const pending = batch.get(key);
        if (pending) {
          guard.stats.coalescedReads += 1;
          return pending;
        }
        const read = guard.schedule('read', operation).finally(() => batch.delete(key));
        batch.set(key, read);
        return read;
      },
    } as T;
  }

  private async schedule(kind: DispatchWaiter['kind'], operation: () => Promise<unknown>): Promise<unknown> {
    await new Promise<void>((resolve) => {
      this.dispatchWaiters.push({ kind, resolve });
      this.drainDispatchWaiters();
    });
    try {
      return await operation();
    } finally {
      if (kind === 'read') this.activeReads -= 1;
      else this.activeExclusive = false;
      this.drainDispatchWaiters();
    }
  }

  private drainDispatchWaiters(): void {
    // Reserve room for every in-flight read to fail. At zero, admit one at a
    // time so dispatchGuarded can return the actual limit error to each caller.
    const capacity = Math.min(READ_CONCURRENCY, Math.max(1, this.failureLimit - this.stats.failures));
    while (!this.activeExclusive && this.dispatchWaiters.length) {
      const next = this.dispatchWaiters[0]!;
      if (next.kind === 'exclusive') {
        if (this.activeReads) return;
        this.activeExclusive = true;
      } else {
        if (this.activeReads >= capacity) return;
        this.activeReads += 1;
      }
      this.dispatchWaiters.shift();
      next.resolve();
    }
  }

  private async dispatchGuarded(
    execute: (args: Record<string, unknown>, context: unknown) => Promise<unknown>,
    server: string,
    name: string,
    args: Record<string, unknown>,
    context: unknown,
  ): Promise<unknown> {
    const { observations } = this.options;
    // 软时限：一切工具关闭，返回收尾提示（不抛错、不计失败）。
    if (this.pastSoftDeadline) {
      this.stats.blocked += 1;
      this.stats.softClosed = true;
      return { error: true, soft_closed: true, message: SOFT_DEADLINE_MESSAGE };
    }
    // 资源硬上限：防烧钱兜底（防的是失控，不指挥流程）。
    if (this.stats.attempts >= this.callLimit) {
      this.stats.blocked += 1;
      throw new Error(`本轮工具调用已达到 ${this.callLimit} 次上限，请用现有证据收尾`);
    }
    if (this.stats.failures >= this.failureLimit) {
      this.stats.blocked += 1;
      throw new Error(`本轮工具失败次数已达到 ${this.failureLimit} 次上限，请说明缺口并收尾`);
    }

    const route = server === 'repository' ? observations.resolveSource?.(args.target) : undefined;
    // 路由在前序状态变更完成后读取，换绑后同参成功缓存和失败签名均不再命中。
    const signature = stableSignature(server, name, args) + (route?.key ?? '');
    const cached = REUSABLE_TOOLS.has(name) ? this.cache.get(signature) : undefined;
    if (cached !== undefined) {
      const cachedRefs = typeof cached === 'object' && cached !== null && 'evidence_refs' in cached
        ? ((cached as { evidence_refs?: Array<{ id?: string }> }).evidence_refs ?? [])
        : [];
      const stale = cachedRefs.some((reference) => !reference.id || !observations.has(reference.id));
      if (!stale) {
        this.stats.cacheHits += 1;
        this.noteNoProgress(true);
        return this.maybeNudge(cached);
      }
    }
    const emptyKey = name === 'search_project_text' && args.cursor == null
      ? emptySearchScopeKey(route?.key ?? '', args)
      : null;
    if (emptyKey && this.completedEmptySearches.has(emptyKey)) {
      this.stats.cacheHits += 1;
      this.noteNoProgress(true);
      return this.maybeNudge({
        result: {
          matches: [],
          scanned_files: this.completedEmptySearches.get(emptyKey),
          unreadable_files: 0,
          truncated: false,
          scan_limit_reached: false,
          next_cursor: null,
          already_scanned_empty: true,
          coverage_hint: '该字面量在当前源码路由与 file_glob 下已完整扫描且为 0 命中（改 limit 重搜结果相同）。' +
            '请勿换 limit、加引号或改大小写重搜同一目标；请换有依据的新符号/关键词，或直接基于已读证据收尾并写明缺口。',
        },
        evidence_refs: [],
      });
    }
    if (this.failedSignatures.get(signature) === false) {
      this.stats.blocked += 1;
      throw new Error('同一调用签名已失败，禁止原样重试；请更换有依据的参数或报告证据缺口');
    }

    this.stats.attempts += 1;
    const isRead = PARALLEL_READ_TOOLS[server]?.has(name);
    if (isRead) this.stats.peakReads = Math.max(this.stats.peakReads, ++this.executingReads);
    const retryingTransient = this.failedSignatures.get(signature) === true;
    let received = false;
    try {
      const raw = await execute(args, context);
      received = true;
      const result = server === 'log' ? unwrapLogResult(raw) : raw;
      this.options.onRawResult?.(name, args, result);
      const navigationStatus = typeof result === 'object' && result !== null && 'status' in result
        ? (result as { status: unknown }).status
        : undefined;
      if (
        CODE_NAVIGATION_TOOLS.has(name) &&
        (isToolResultError(result) || ['unavailable', 'disabled', 'failed', 'error'].includes(String(navigationStatus)))
      ) {
        throw new Error(`代码导航失败，请回退到 search_project_text：${truncate(result)}`);
      }
      if (retryingTransient) this.failedSignatures.set(signature, false);

      if (server === 'repository') {
        if (isToolResultError(result) || ['unbound', 'unavailable', 'failed', 'error'].includes(String(navigationStatus))) {
          return result;
        }
      }

      let guided = result;
      if (name === 'search_project_text') {
        if (typeof result === 'object' && result !== null && !Array.isArray(result)) {
          const page = { ...result, matches: 'matches' in result && Array.isArray(result.matches) ? result.matches : undefined };
          if (route) this.searchCoverage.observe(route.key, args, page);
          this.observeEmptySearchCompletion(route?.key ?? '', args, page);
          const coverage = searchHint(page);
          if (coverage) guided = { ...result, coverage_hint: coverage };
        }
      }
      if (name === 'read_project_file') {
        const hint = sourceReadHint(result);
        if (hint && typeof result === 'object' && result !== null) guided = { ...result, coverage_hint: hint };
      }

      const observed = observations.capture(name, args, guided, route);
      if (this.options.onObservation && typeof observed === 'object' && observed !== null &&
          'evidence_refs' in observed && Array.isArray(observed.evidence_refs)) {
        for (const ref of observed.evidence_refs) {
          if (typeof ref?.id === 'string' && observations.get(ref.id)) this.options.onObservation(ref.id);
        }
      }
      const observedResult = typeof observed === 'object' && observed !== null && 'result' in observed
        ? (observed as { result: unknown }).result
        : observed;

      const empty = observedResult === null || observedResult === '' ||
        (typeof observedResult === 'object' && observedResult !== null &&
          (('hits' in observedResult && Array.isArray((observedResult as { hits: unknown }).hits) &&
              (observedResult as { hits: unknown[] }).hits.length === 0) ||
            ('matches' in observedResult && Array.isArray((observedResult as { matches: unknown }).matches) &&
              (observedResult as { matches: unknown[] }).matches.length === 0)));
      const navigationKeys = CODE_NAVIGATION_TOOLS.has(name) ? navigationResultKeys(observedResult) : null;
      const fingerprint = resultFingerprint(name, observedResult);
      let noProgress =
        empty || navigationKeys?.size === 0 ||
        this.resultSignatures.has(fingerprint);
      if (SEARCH_TOOLS.has(name) || navigationKeys !== null) {
        const keys = navigationKeys ?? searchResultKeys(observed);
        const previous = this.searchSeen.get(name) ?? new Set<string>();
        if (keys.size > 0 && [...keys].every((key) => previous.has(key))) noProgress = true;
        if (keys.size > 0) this.searchSeen.set(name, new Set([...previous, ...keys]));
      }
      this.noteNoProgress(noProgress);
      this.resultSignatures.add(fingerprint);
      if (route !== null && REUSABLE_TOOLS.has(name) && !isToolResultError(result)) this.cache.set(signature, observed);
      // 日志结果只在呈现给模型的这一跳投影成 Markdown；
      // 注册/缓存/指纹都基于原始 JSON，保真与行为不变。
      return this.maybeNudge(this.present(server, observed));
    } catch (error) {
      if (server === 'log' && !received) this.options.onLogFailure?.(name, args);
      this.stats.failures += 1;
      this.failedSignatures.set(signature, !retryingTransient && transientFailure(error));
      throw error;
    } finally {
      if (isRead) this.executingReads -= 1;
    }
  }

  /** 仅当整条游标链每一页均完整扫描过文件（scanned_files > 0）且 0 命中、终端页完整扫完时，才把该 (route, query, file_glob) 记为完整空搜。 */
  private observeEmptySearchCompletion(routeKey: string, args: Record<string, unknown>, page: SourceSearchPage): void {
    if (!Array.isArray(page.matches) || page.matches.length) return;
    if (typeof page.scanned_files !== 'number' || !Number.isSafeInteger(page.scanned_files) || page.scanned_files <= 0 ||
        (page.unreadable_files !== undefined && page.unreadable_files !== 0)) return;
    const key = emptySearchScopeKey(routeKey, args);
    const cursorKey = (cursor: string) => JSON.stringify([key, cursor]);
    if (args.cursor != null && (typeof args.cursor !== 'string' || !this.pendingEmptyCursors.has(cursorKey(args.cursor)))) return;
    const next = nextEmptyWindow(page);
    if (next && next !== args.cursor) {
      this.pendingEmptyCursors.add(cursorKey(next));
      return;
    }
    if (lastSearchPage(page) ||
        (args.cursor == null && page.next_cursor == null &&
         page.truncated === undefined && page.scan_limit_reached === undefined)) {
      this.completedEmptySearches.set(key, page.scanned_files);
    }
  }

  private noteNoProgress(noProgress: boolean): void {
    this.consecutiveNoProgress = noProgress ? this.consecutiveNoProgress + 1 : 0;
  }

  /** 连续无进展达到阈值时在结果里附提醒文本；不打断、不限制后续调用。 */
  private maybeNudge(result: unknown): unknown {
    if (this.consecutiveNoProgress < this.noProgressNudgeAt) return result;
    this.stats.nudges += 1;
    if (typeof result === 'object' && result !== null && !Array.isArray(result)) {
      return { ...result, round_guard_reminder: NO_PROGRESS_REMINDER };
    }
    return { result, round_guard_reminder: NO_PROGRESS_REMINDER };
  }

  /** 日志工具（log 命名空间）的结果在送模型前做 Markdown 投影；其余原样。 */
  private present(server: string, result: unknown): unknown {
    if (server !== 'log') return result;
    if (typeof result !== 'object' || !result || !('evidence_refs' in result) ||
        !Array.isArray(result.evidence_refs) || !('result' in result)) return projectLogResult(result);
    const markdown = projectLogResult(result.result);
    if (typeof markdown !== 'string') return result;
    const refs = result.evidence_refs.map(ref => `${ref.id} (${ref.location})`).join('、');
    return markdown.replace('\n', () => `\nevidence_refs: ${refs}\n`);
  }
}
