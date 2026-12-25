import { incompleteLogResult } from './result-coverage.js';
import { sourceBatch } from './source-read.js';
import { logFieldMetadata } from './incident-evidence.js';
import { LOG_PROJECTION_HEADER } from './log-projection.js';
import { requestMetadata, type RequestTarget } from './request-evidence.js';
import { createHash } from 'node:crypto';
import { platformOfSourcePath, type SourceRoute, type SourceMount } from './source-binding.js';

import type {
  SourceRepositoryBinding,
  SourceSnapshotIdentity,
} from '../domain/schemas.js';

/**
 * 瘦观测注册表：去编排化后的证据机制（替代 EvidenceLedger）。
 *
 * 职责收窄为三件事：
 * 1. 给真实观测发放稳定 ev-ID（内容哈希，跨进程/跨轮同内容同 ID）；
 * 2. 保留观测元数据（kind/source/location/observation_context/source_context），
 *    供防伪存在性校验与协查上下文使用；
 * 3. 跨轮恢复：append-only、无淘汰、无墓碑——观测一经登记永不"过期"。
 *
 * 不再承担：excerpt 逐字校验、报告 draft 解析、容量淘汰。最终答案的证据引用
 * 由 final-answer-validator 做存在性校验，摘录真实性交给模型自律与评测。
 */

export type ObservationEntry = {
  id: string;
  kind: string;
  source: string;
  location: string | null;
  observation_context?: Record<string, unknown>;
  source_context?: SourceSnapshotIdentity & { path: string };
};

export type ObservationSnapshot = {
  entries: ObservationEntry[];
  registry_version: 1;
  active_topic_id?: string;
  active_ids?: string[];
};

const SOFT_ENTRY_LIMIT = 500;

// Attach only the minimal per-attempt comparison metadata. A grouped citation
// can contain multiple attempts even when it has no single shared branch.
function attemptMarkers(rows:unknown[], metadata:ReturnType<typeof requestMetadata>[]) {
  // For each shared parent and field we need only the first observation,
  // one distinct attempt and one distinct value, regardless of row order.
  type Marker = { parent:string; field:string; attempt:string; value:string };
  const witnesses = new Map<string,Marker[]>();
  const parents = (metadata[0]?.request_hashes ?? []).filter(parent =>
    metadata.every(record=>record.request_hashes?.includes(parent)));
  if (!parents.length) return {};
  for (const [index,row] of rows.entries()) {
    const keys = metadata[index]?.attempt_keys;
    if (!keys) continue;
    const fields = logFieldMetadata([row]).log_field_hashes as Record<string,string> | undefined;
    for (const field of ['branch','reasonCode','errorCode','bizCode']) {
      const value = fields?.[field];
      if (!value) continue;
      for (const parent of parents) {
        const attempt = keys[parent];
        if (!attempt) continue;
        const key = parent + ':' + field;
        const selected = witnesses.get(key) ?? [];
        const provesConflict = selected.length === 2 && selected.some(marker =>
          marker.attempt !== attempt && marker.value !== value);
        if (!selected.length || (selected.length === 1 &&
            (selected[0]!.attempt !== attempt || selected[0]!.value !== value)) || provesConflict) {
          selected.push({parent,attempt,field,value});
          witnesses.set(key,selected);
        }
      }
    }
  }
  const markers = [...witnesses.values()].flat();
  return markers.length ? {attempt_markers:markers} : {};
}

function sha256(value: string): string {
  return createHash('sha256').update(value, 'utf8').digest('hex');
}

// Match Python json.dumps(..., sort_keys=True): spaces and Unicode escapes are
// part of the persisted evidence ID contract (kept identical to EvidenceLedger).
function pythonJson(value: unknown): string {
  if (value === null) return 'null';
  if (typeof value === 'string') {
    let escaped = '"';
    for (const char of value) {
      const point = char.codePointAt(0)!;
      if (char === '"') escaped += '\\"';
      else if (char === '\\') escaped += '\\\\';
      else if (char === '\b') escaped += '\\b';
      else if (char === '\f') escaped += '\\f';
      else if (char === '\n') escaped += '\\n';
      else if (char === '\r') escaped += '\\r';
      else if (char === '\t') escaped += '\\t';
      else if (point < 0x20 || point > 0x7e) {
        if (point <= 0xffff) {
          escaped += `\\u${point.toString(16).padStart(4, '0')}`;
        } else {
          const adjusted = point - 0x10000;
          const high = 0xd800 + (adjusted >> 10);
          const low = 0xdc00 + (adjusted & 0x3ff);
          escaped += `\\u${high.toString(16)}\\u${low.toString(16)}`;
        }
      } else escaped += char;
    }
    return `${escaped}"`;
  }
  if (typeof value === 'number' || typeof value === 'boolean') return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map(pythonJson).join(', ')}]`;
  if (typeof value === 'object') {
    const record = value as Record<string, unknown>;
    const keys = Object.keys(record).sort();
    return `{${keys.map((key) => `${pythonJson(key)}: ${pythonJson(record[key])}`).join(', ')}}`;
  }
  return 'null';
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isSafeRelativePath(value: string): boolean {
  const normalized = value.replaceAll('\\', '/');
  return Boolean(normalized) && !normalized.startsWith('/') && !normalized.split('/').some((part) => part === '.' || part === '..' || part === '');
}

export class ObservationRegistry {
  // Round-local only. A partial page cannot prove an identifier is absent.
  private readonly completeFileNames = new Map<string, Set<string>>();

  sourceIdentifiers(id: string): ReadonlySet<string> | undefined {
    return this.completeFileNames.get(id);
  }

  private readonly archive = new Map<string, ObservationEntry>();
  private topicId?: string;
  readonly entries = new Map<string, ObservationEntry>();
  readonly userRefs = new Map<string, string>();
  readonly inputTexts: string[];

  constructor(options: {
    onFixtureObservation?: (id: string, text: string, page?: Record<string, unknown>) => void;
    targetRequests?: readonly RequestTarget[];
    inputTexts?: string[];
    topicId?: string;
    resolveSource?: (target: unknown) => SourceRoute | null;
    sourceContext?: SourceSnapshotIdentity;
    sourceContexts?: readonly SourceRepositoryBinding[];
    /**
     * 多平台对照槽归因 resolver（设计④）：按 target（平台名或 compare 别名）解析归属侧 contexts。
     * 返回 null → target 指向主绑定平台，归主侧；返回 {contexts} → 对照侧（空数组=未绑定，拒绝登记）。
     * 对照绑定在轮内由 prepare_source 晚于注册表构造发生，故用 thunk 延迟读取。
     */
    compareSourceContexts?: (target: string) => { contexts: readonly SourceRepositoryBinding[] } | null;
  } = {}) {
    this.topicId = options.topicId;
    this.onFixtureObservation = options.onFixtureObservation;
    this.resolveSource = options.resolveSource;
    this.targetRequests = options.targetRequests ?? [];
    this.inputTexts = [...(options.inputTexts ?? [])];
    this.sourceContext = options.sourceContext;
    this.sourceContexts = [...(options.sourceContexts ?? [])];
    this.compareSourceContexts = options.compareSourceContexts;
  }

  readonly resolveSource?: (target: unknown) => SourceRoute | null;
  private readonly onFixtureObservation?: (id: string, text: string, page?: Record<string, unknown>) => void;
  private readonly targetRequests: readonly RequestTarget[];
  private readonly sourceContext?: SourceSnapshotIdentity;
  private readonly sourceContexts: readonly SourceRepositoryBinding[];
  private readonly compareSourceContexts?: (target: string) => { contexts: readonly SourceRepositoryBinding[] } | null;

  registerUserTexts(): Array<{ id: string }> {
    return this.inputTexts.map((text) => {
      const id = `ev-user-${sha256(text).slice(0, 12)}`;
      if (!this.userRefs.has(id)) this.userRefs.set(id, text);
      return { id };
    });
  }

  /** 最终答案校验器的存在性查询：注册表条目与用户引用均可引用。 */
  has(id: string): boolean {
    return this.entries.has(id) || this.userRefs.has(id);
  }

  /** 元数据查询（如按 id 取 location），供校验器生成纠错反馈。 */
  get(id: string): ObservationEntry | undefined {
    return this.entries.get(id);
  }

  /** Reattach only complete, digest-matched user lines for this model turn. */
  pastedLines(): Map<string, string> {
    const wanted = new Set([...this.entries.values()].flatMap(entry =>
      entry.source === 'mcp:parse_hilog' ? [entry.observation_context?.line_sha256] : []));
    const lines = new Map<string,string>();
    if (wanted.size) {
      for (const input of this.inputTexts) {
        for (const line of input.split(/\r?\n/)) {
          const digest = sha256(line.trim());
          if (wanted.has(digest)) lines.set(digest,line.trim());
        }
      }
    }
    return lines;
  }

  get size(): number {
    return this.entries.size;
  }

  private add(entry: ObservationEntry): void {
    this.archive.delete(entry.id);
    this.entries.set(entry.id, entry);
  }

  // Keep correlation hashes private to the registry, outside the model's tool result.
  private addRuntimeEvidence(entry: ObservationEntry, text: string): void {
    const metadata = requestMetadata(text);
    const fields = entry.kind === 'log' ? {...logFieldMetadata([text]),...attemptMarkers([text],[metadata])} : {};
    this.add(metadata.request_hashes ? {
      ...entry, observation_context: { ...entry.observation_context, request_hashes:metadata.request_hashes, ...fields },
    } : entry);
  }

  /** Only runtime-owned receipt metadata can enter here, never answer text. */
  restoreReceipt(entry: ObservationEntry): void {
    if (!this.entries.has(entry.id)) {
      this.add({ ...entry, observation_context: { ...entry.observation_context, receipt_only: true } });
    }
  }

  snapshot(): ObservationSnapshot {
    return {
      entries: [...this.archive.values(), ...this.entries.values()],
      ...(this.topicId ? { active_topic_id: this.topicId } : {}),
      ...(this.topicId || this.archive.size ? { active_ids: [...this.entries.keys()] } : {}),
      registry_version: 1,
    };
  }

  /**
   * 兼容读取：新快照（registry_version=1）直接恢复；旧 EvidenceLedger 快照
   * （ledger_version=2）只取 entries 的元数据字段，忽略 texts/evicted/容量配置。
   * 用户引用不持久化——ID 由用户文本内容哈希决定，每轮用 inputTexts 重新注册。
   * options 与构造器一致；compareSourceContexts 为轮内晚绑定的 target 感知 resolver。
   */
  static restore(
    state: unknown,
    options: ConstructorParameters<typeof ObservationRegistry>[0] = {},
  ): ObservationRegistry {
    const registry = new ObservationRegistry(options);
    const snapshot = isRecord(state) ? state : {};
    registry.topicId = options.topicId ?? (typeof snapshot.active_topic_id === 'string' ? snapshot.active_topic_id : undefined);
    const allowed = registry.topicId || Array.isArray(snapshot.active_ids) ? new Set(registry.topicId === snapshot.active_topic_id
      && Array.isArray(snapshot.active_ids) ? snapshot.active_ids : []) : null;
    if (!Array.isArray(snapshot.entries)) return registry;
    for (const raw of snapshot.entries) {
      if (!isRecord(raw) || typeof raw.id !== 'string' || !raw.id) continue;
      if (registry.entries.has(raw.id) || registry.archive.has(raw.id)) continue;
      const receipt = raw.source === 'compass:compass_followup'
        || (isRecord(raw.observation_context) && raw.observation_context.receipt_only === true);
      const target = receipt || (allowed && !allowed.has(raw.id)) ? registry.archive : registry.entries;
      target.set(raw.id, {
        id: raw.id,
        kind: typeof raw.kind === 'string' ? raw.kind : 'unknown',
        source: typeof raw.source === 'string' ? raw.source : 'unknown',
        location: typeof raw.location === 'string' ? raw.location : null,
        ...(isRecord(raw.observation_context) ? { observation_context: raw.observation_context } : {}),
        ...(isRecord(raw.source_context)
          ? { source_context: raw.source_context as ObservationEntry['source_context'] }
          : {}),
      });
    }
    // Only activate stored row references from active-topic log groups.
    const requested = new Set(registry.targetRequests.filter(t=>'base' in t).map(t=>t.hash));
    if (requested.size) for (const entry of [...registry.entries.values()]) {
      const deferred = entry.observation_context?.deferred_attempts;
      if (entry.kind !== 'log' || !Array.isArray(deferred)) continue;
      for (const row of deferred) {
        if (!isRecord(row) || row.kind !== 'log' || row.source !== entry.source ||
            typeof row.id !== 'string' || !/^ev-[a-f0-9]{16}$/.test(row.id) ||
            typeof row.location !== 'string' || !isRecord(row.observation_context)) continue;
        const hashes = row.observation_context.request_hashes;
        if (Array.isArray(hashes) && hashes.some(hash=>requested.has(hash)) && !registry.has(row.id)) {
          registry.add({id:row.id,kind:'log',source:entry.source,location:row.location,
            observation_context:row.observation_context});
        }
      }
    }
    return registry;
  }

  /**
   * 工具结果观测登记：为每个真实返回的观测行发放 ev-ID 并登记元数据。
   * 与 EvidenceLedger.capture 的 ID 生成逻辑逐字节一致（内容哈希契约）。
   */
  capture(
    name: string, arguments_: Record<string, unknown>, result: unknown,
    route: SourceRoute | null | undefined = this.resolveSource?.(arguments_.target),
  ): unknown {
    if (['query', 'cloud_search', 'search_both_logs', 'dsl_search'].includes(name)) {
      return this.captureLogs(name, arguments_, result);
    }
    if (name === 'consult_compass' || name === 'compass_followup') {
      return this.captureConsult(name, result);
    }
    const observedTools = new Set(['read_project_file', 'search_project_text', 'parse_hilog']);
    if (!observedTools.has(name)) return result;

    if (
      name === 'parse_hilog' &&
      !(typeof arguments_.log_text === 'string' && arguments_.log_text.length > 0 &&
        this.inputTexts.some((text) => text.includes(arguments_.log_text as string)))
    ) {
      return {
        evidence_refs: [],
        result,
        limitation: '解析输入未对应已提供的日志，不能作为本次故障的观测证据。',
      };
    }

    // target 是懒代理的路由参数（多平台对照）：不进入 ev-ID 内容哈希——主绑定端"省略 target"
    // 与"显式 target=incident"必须同 ID；它只决定 source_context 归属哪一侧绑定。
    const targetRoute = typeof arguments_.target === 'string' && arguments_.target !== 'incident'
      ? arguments_.target as string : null;
    const resolved = targetRoute !== null && this.compareSourceContexts
      ? this.compareSourceContexts(targetRoute) : null;
    // resolver 缺省时维持旧语义：非 incident target 一律按对照侧（空 contexts → 拒绝登记），防误归因主绑定。
    const compareSlot = targetRoute !== null && (this.compareSourceContexts ? resolved !== null : true);
    const { target: _routeOnly, ...idArguments } = arguments_;
    const slotContexts = route !== undefined
      ? (route?.mounts ?? [])
      : compareSlot ? (resolved?.contexts ?? []) : undefined;
    const bindingsActive = slotContexts !== undefined || this.sourceContexts.length > 0;

    let rows: unknown[];
    if (name==='read_project_file' && (arguments_.additional_ranges!=null ||
        (isRecord(result) && result.additional_pages!==undefined))) {
      const pages=sourceBatch(arguments_,result);
      if (!pages) return {evidence_refs:[],result,limitation:'源码分段与请求或预算不符，未登记证据。'};
      rows=pages;
    } else if (name === 'parse_hilog' && isRecord(result) && Array.isArray(result.error_lines)) {
      rows = [...result.error_lines, ...(Array.isArray(result.request_lines) ? result.request_lines : [])];
    } else if (
      name === 'search_project_text' && isRecord(result) && Array.isArray(result.matches)
    ) {
      rows = result.matches;
    } else {
      rows = Array.isArray(result) ? result : [result];
    }

    const evidenceRefs: ObservationEntry[] = [];
    let sourcePathsRejected = 0;
    const pasted = name === 'parse_hilog' ? (arguments_.log_text as string).split(/\r?\n/) : [];
    const originalLines = name === 'parse_hilog' ? new Set(this.inputTexts.flatMap(value =>
      value.split(/\r?\n/).map(line => line.trim()))) : undefined;
    for (const row of rows) {
      if (!isRecord(row)) continue;
      const text = row.content ?? row.excerpt ?? '';
      if (typeof text !== 'string' || !text.trim()) continue;
      const path = String(row.path ?? 'pasted-hilog').trim() || 'pasted-hilog';
      const line = row.line ?? row.start_line ?? 1;
      const location = `${String(path)}:${String(line)}`;
      const sourceContext = name === 'parse_hilog' ? undefined : this.sourceContextForPath(path, slotContexts);
      if (name !== 'parse_hilog' && bindingsActive && !sourceContext) {
        sourcePathsRejected += 1;
        continue;
      }
      const idPayload = pythonJson([name, idArguments, location, text, sourceContext]);
      const entry: ObservationEntry = {
        id: `ev-${sha256(idPayload).slice(0, 16)}`,
        kind: name === 'parse_hilog' ? 'log' : 'source',
        source: `mcp:${name}`,
        location,
        ...(sourceContext ? { source_context: sourceContext } : {}),
      };
      // Preserve content IDs across aliases and restores. Reading the same
      // shared file from two routes explicitly records both observed clients.
      if (sourceContext && route?.platform) {
        const rawTarget = targetRoute;
        const explicitSlot = typeof rawTarget === "string" && rawTarget !== "incident" && rawTarget !== "";
        const filePlatform = explicitSlot ? undefined : platformOfSourcePath(sourceContext.path);
        const context = this.get(entry.id)?.observation_context;
        const previous = context?.receipt_only ? undefined : context?.source_platforms;
        const platforms = Array.isArray(previous) ? previous.filter(value => typeof value === 'string') : [];
        entry.observation_context = {
          ...(context?.file_platform && context.file_platform !== filePlatform ? { file_platform: context.file_platform } : {}),
          source_platforms: [...new Set([...platforms, route.platform])],
        };
        if (filePlatform) entry.observation_context.file_platform = filePlatform;
      }
      if (name === 'read_project_file' && typeof line === 'number' && Number.isSafeInteger(line) && line > 0
          && typeof row.end_line === 'number' && Number.isSafeInteger(row.end_line) && row.end_line >= line) {
        // The repository reader delivers contiguous, numbered lines. Never infer
        // coverage from requested_end_line or from the next-page cursor.
        const lines = text.split('\n');
        if (lines.length === row.end_line - line + 1 && lines.every((value, i) => value.startsWith((line + i) + ': '))) {
          entry.observation_context = { ...entry.observation_context, delivered_end_line: row.end_line };
          if (this.targetRequests.length && line === 1 && row.end_line === row.total_lines &&
              row.truncated === false && !row.has_more_in_file && text.length <= 12000) {
            this.completeFileNames.set(entry.id, new Set(text.match(/[a-zA-Z_$][\w$]*/g)));
          }
        }
      }
      if (name === 'parse_hilog') {
        const original = pasted[Number(line) - 1]?.trim();
        if (!original || !original.startsWith(text.trim())) continue;
        // A substring of an ID must never be promoted to an exact match, even
        // if the excerpt was clipped at the parser's display boundary.
        const full = originalLines?.has(original) && original === text.trim();
        if (full) this.addRuntimeEvidence({ ...entry, observation_context: { line_sha256: sha256(original) } }, original);
        else this.add(entry);
      } else this.add(entry);
      if (name !== 'parse_hilog' || this.get(entry.id)?.observation_context?.line_sha256) {
        this.onFixtureObservation?.(entry.id, text, name === 'read_project_file' ? row : undefined);
      }
      evidenceRefs.push(entry);
    }

    const softLimitReached = this.entries.size > SOFT_ENTRY_LIMIT;
    return {
      evidence_refs: evidenceRefs,
      result,
      ...(sourcePathsRejected > 0 ? { source_paths_rejected: sourcePathsRejected } : {}),
      ...(evidenceRefs.length === 0 && rows.length > 0 && bindingsActive && name !== 'parse_hilog'
        ? {
          limitation: compareSlot
            ? '对照端路径无法归属对照快照的仓库挂载点（或对照端未绑定），未登记为观测。'
            : '源码路径无法归属当前会话绑定的仓库挂载点，未登记为观测。',
        }
        : {}),
      ...(softLimitReached
        ? { observation_soft_limit: true, limitation: '观测条目已超过 500 条软上限，请停止泛化取证、用已有观测收尾。' }
        : {}),
    };
  }

  /**
   * 日志仅按非空服务/主题分组登记，避免大查询逐行产生数千条 ID。
   * 原文只参与哈希，不写入会话快照。部分失败不影响已取得的日志，
   * 空结果和失败描述自身不能登记成正向观测。
   */
  private captureLogs(name: string, args: Record<string, unknown>, result: unknown): unknown {
    if (typeof result === 'string' && result.startsWith(LOG_PROJECTION_HEADER + '\n')) {
      // 旧 fixture 保存的是已投影的工具文本。按整次查询的实际内容重发 ID，
      // 不能信任文本自带的编号，也不能从展示文本推断双侧覆盖。
      const body = result.replace(/^(#[^\n]*)\nevidence_refs: [^\n]*\n/, '$1\n');
      if (!body.includes('\n> 投影说明：') || !/^## [^\n]+（[1-9]\d* 条）/m.test(body)
          || !/^(?:\| .*\||公共：)/m.test(body)) return body;
      const entry: ObservationEntry = {
        id: `ev-${sha256(pythonJson([name, args, 'projection', body])).slice(0, 16)}`,
        kind: 'log', source: `mcp:${name}`, location: '已回放的日志查询',
        observation_context: { projection: true, partial: incompleteLogResult(name, args, body) },
      };
      this.add(entry);
      return { evidence_refs: [entry], result: body };
    }
    if (!isRecord(result) || result.error || result.isError || result.ok === false) return result;
    const refs: ObservationEntry[] = [];
    const partial = incompleteLogResult(name, args, result);
    const register = (side: string, group: unknown, index: number) => {
      if (!isRecord(group) || group.error || group.isError || group.ok === false) return;
      const rows = name === 'dsl_search' ? group.hits : group.logs;
      if (!Array.isArray(rows) || !rows.some(row => isRecord(row) && Object.keys(row).length > 0)) return;
      const label = group.topic ?? group.service_id ?? group.service ?? group.name ?? index;
      const location = `${side}/${String(label).slice(0, 160)} [${rows.length} 条]`;
      const entry: ObservationEntry = {
        id: `ev-${sha256(pythonJson([name, args, side, label, group.start, group.end, rows])).slice(0, 16)}`,
        kind: 'log', source: `mcp:${name}`, location,
        observation_context: { side, count: rows.length, partial },
      };
      // Keep the service/topic reference stable for comparisons. With multiple
      // requests, issue separate IDs for selected rows without modifying the group hash.
      const metadata = rows.map((row): ReturnType<typeof requestMetadata> => isRecord(row) ? requestMetadata(row) : {});
      const rowHashes = metadata.map(record=>record.request_hashes);
      const scopes: {hash:string; field:string}[] = [...this.targetRequests];
      // Retain a small set of row digests for corrections. When an attempt
      // is specified, expose only the requested references in this turn.
      const first = this.targetRequests[0];
      const deferred: ObservationEntry[] = [];
      if (first && (this.targetRequests.length === 1 || 'base' in first)) {
        const base = 'base' in first ? first.base : first;
        for (const record of metadata) {
          if (scopes.length >= 6) break;
          const hash = record.attempt_keys?.[base.hash];
          if (hash && !scopes.some(scope=>scope.hash===hash)) scopes.push({hash,field:base.field+'+attempt'});
        }
      }
      for (const target of scopes) {
        const matching = rowHashes.flatMap((hashes,i) => hashes?.includes(target.hash) ? [i+1] : []);
        if (!matching.length || matching.length === rows.length) continue;
        const positions = matching.slice(0,6).join('、') + (matching.length > 6 ? '…' : '');
        const scoped: ObservationEntry = {
          ...entry,
          id: 'ev-' + sha256(pythonJson([entry.id, target.hash, matching])).slice(0,16),
          location: location + ' 目标' + target.field + ' 第' + positions + '行',
          observation_context: { side, count: matching.length, partial },
        };
        const hashes = rowHashes[matching[0]!-1]!.filter(hash =>
          matching.every(position=>rowHashes[position-1]?.includes(hash)));
        const matchedRows = matching.map(position=>rows[position-1]);
        const indexed = { ...scoped, observation_context:{...scoped.observation_context, request_hashes:hashes,
          ...logFieldMetadata(matchedRows),...attemptMarkers(matchedRows,matching.map(pos=>metadata[pos-1]!))} };
        if (first && 'base' in first && !this.targetRequests.some(item=>item.hash===target.hash)) {
          deferred.push(indexed);
          continue;
        }
        this.add(indexed);
        refs.push(scoped);
      }
      // An unlabelled row must not inherit the only ID present elsewhere in the group.
      const shared = rowHashes[0]?.filter(hash => rowHashes.every(hashes => hashes?.includes(hash)));
      this.add({ ...entry, observation_context:{...entry.observation_context,
        ...(shared?.length ? {request_hashes:shared, ...logFieldMetadata(rows),...attemptMarkers(rows,metadata)} : {}),
        ...(deferred.length ? {deferred_attempts:deferred} : {}),
      } });
      refs.push(entry);
    };
    if (name === 'search_both_logs') {
      for (const side of ['logcenter', 'cloud']) {
        const branch = result[side];
        if (!isRecord(branch) || branch.error || branch.isError || branch.ok === false) continue;
        if (Array.isArray(branch.results)) branch.results.forEach((group, index) => register(side, group, index));
        else register(side, branch, 0);
      }
    } else {
      register(name === 'cloud_search' ? 'cloud' : 'logcenter', result, 0);
    }
    return refs.length ? { evidence_refs: refs, result } : result;
  }

  private sourceContextForPath(
    rawPath: string,
    contexts?: readonly SourceMount[],
  ): (SourceSnapshotIdentity & { path: string }) | undefined {
    const path = rawPath.replaceAll('\\', '/').trim();
    if (!isSafeRelativePath(path)) return undefined;
    const list = contexts ?? this.sourceContexts;
    if (list.length > 0) {
      const binding = [...list]
        .sort((left, right) => right.mount_path.length - left.mount_path.length)
        .find((item) => item.mount_path === '' || path === item.mount_path || path.startsWith(`${item.mount_path}/`));
      if (!binding) return undefined;
      const relativePath = binding.mount_path === '' ? path : path.slice(binding.mount_path.length + 1);
      if (!relativePath) return undefined;
      return {
        repository_id: binding.repository_id,
        resolved_commit: binding.resolved_commit,
        path: relativePath,
      };
    }
    // 显式传入空列表（对照端未绑定）时不回落事故端身份，防止跨端误归因。
    if (contexts) return undefined;
    return this.sourceContext ? { ...this.sourceContext, path } : undefined;
  }

  /**
   * Compass 协查完成态结论登记为正式观测（kind=external）：与本地观测同表、同存在性校验、
   * 同 ev-ID 引用纪律——协查结论与本地证据同级参与诊断，不做"未验证"降级标注。
   * 失败/超时/预算耗尽可能携带部分文本，不是完成态结论，不登记。
   */
  private captureConsult(name: string, result: unknown): unknown {
    if (!isRecord(result)) return result;
    if (result.status !== 'completed' || result.truncated === true) return result;
    const text = result.conclusion;
    if (typeof text !== 'string' || !text.trim()) return result;
    const consultationId = typeof result.consultation_id === 'string' ? result.consultation_id : null;
    const idPayload = pythonJson([name, { consultation_id: consultationId }, null, text]);
    const entry: ObservationEntry = {
      id: `ev-${sha256(idPayload).slice(0, 16)}`,
      kind: 'external',
      source: 'compass:' + name,
      location: null,
      ...(consultationId
        ? { observation_context: { consultation_id: consultationId, truncated: result.truncated === true } }
        : {}),
    };
    this.addRuntimeEvidence(entry, text);
    const softLimitReached = this.entries.size > SOFT_ENTRY_LIMIT;
    return {
      evidence_refs: [entry],
      result,
      ...(softLimitReached
        ? { observation_soft_limit: true, limitation: '观测条目已超过 500 条软上限，请停止泛化取证、用已有观测收尾。' }
        : {}),
    };
  }

}
