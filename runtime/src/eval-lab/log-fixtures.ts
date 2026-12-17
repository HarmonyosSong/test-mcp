/**
 * 日志 fixture 捕获纯函数（2026-12-10，A 方案精确回放）。
 *
 * 数据源真相（设计 §3/§8 审查裁决）：
 * - trace 的 input_preview/output_preview 在缺省配置下「2M 上限内基本完整」，是 args+result 双完整的主源；
 * - offload 的 args_summary 只是 80 字符头部截断摘要（context-eviction.ts truncateMiddle），仅 result_text 完整；
 * - 两源无法按调用 id 精确 join（offload 文件名＝toolCallId，trace FlowTool 无 toolCallId）。
 *
 * 因此：以 trace 为主源捕获；offload 仅在 trace result 截断、且按 tool+args 前缀+落盘先后（stored_at >= started_at，无上界）
 * **唯一**命中时补全量结果。完整 args 恢复不了的调用直接丢弃（A 方案精确匹配不容忍残缺键）。本模块纯函数、无 IO。
 */

/** 单条 fixture 观测：tool + 完整 args + 结果文本 + 保真度。 */
export type LogFixtureEntry = {
  tool: string;
  args: Record<string, unknown>;
  result_text: string;
  is_error?: true;
  /** full＝结果完整可参与回放；truncated＝preview 截断，仅计数展示、不参与回放匹配。 */
  fidelity: 'full' | 'truncated';
};

/** fixture 文件 schema（存储于 eval/datasets/fixtures/<case-id>.json，随题库 git 走）。 */
export type LogFixtureFile = {
  case_id: string;
  source_conversation: string;
  source_message?: string;
  captured_at: string;
  /** 捕获时从真 log-mcp tools/list 抓取的 inputSchema 快照，mock 原样服务防 schema 漂移。 */
  tool_schemas: Record<string, unknown>;
  entries: LogFixtureEntry[];
  dropped: Array<{ tool: string; reason: string }>;
};

/** fixtures 目录名（ loaders 的 /\.ya?ml$/ 过滤天然忽略其中的 json）。 */
export const FIXTURES_DIRNAME = 'fixtures';

/** trace preview 截断标记：preview() 截断时末尾追加「…」（conversation-span-file-exporter.ts:373）。 */
const TRUNCATION_MARKER = '…';

/** 键排序递归稳定 stringify：对象按键排序、数组保序，用于生成与键插入顺序无关的匹配键。 */
function stableStringify(value: unknown): string {
  if (value === null || typeof value !== 'object') {
    // 基本类型直接 JSON 序列化；undefined 等非 JSON 值兜底为 null（args 来自 JSON.parse，正常不含）。
    return JSON.stringify(value) ?? 'null';
  }
  if (Array.isArray(value)) {
    return `[${value.map((item) => stableStringify(item)).join(',')}]`;
  }
  const record = value as Record<string, unknown>;
  const keys = Object.keys(record).sort();
  return `{${keys.map((key) => `${JSON.stringify(key)}:${stableStringify(record[key])}`).join(',')}}`;
}

/** 去重/回放匹配键＝tool + '\n' + 键排序稳定 JSON。 */
export function fixtureMatchKey(tool: string, args: Record<string, unknown>): string {
  return `${tool}\n${stableStringify(args)}`;
}

/** 宽松判定记录对象（非 null、非数组的 object）。 */
function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

/**
 * args 默认值规范化（2026-12-10 用户批准设计变更：跨模型 args 形态差异）。
 *
 * 背景：源会话模型发稀疏 args（只带显式参数），评测模型可能把 schema 默认值全部显式写出，
 * 语义相同的查询被字节级匹配击穿（T6 验收 hits 全 0）。匹配前按 schema.properties 的 default
 * 补齐**缺失键**，两侧同口径规范化后再算匹配键——仍是 A 方案：只回放原会话查过的，不引入新数据。
 *
 * 规则：
 * - 缺失键（值为 undefined，JSON 语义下即不存在）且属性 schema 声明了 default → 补 default（含 default:null）；
 * - 显式值一律不覆盖（**显式 null 也算显式值**，不被 default 替换）；显式非默认值规范化后仍不同键 → 照样 miss；
 * - 已存在的对象值按属性 schema 的嵌套 properties 递归补齐；缺失的嵌套对象键**不**按子级 default 凭空合成
 *   （传不传该对象是真实语义差异，无顶层 default 保持缺失）；补齐的顶层 default 本身为对象且有嵌套
 *   properties 时同口径递归补子级 default（T8 Minor，不改 schema 原对象）；
 * - 无 schema / 非对象 schema / 无 properties → 原样返回（向后兼容）；
 * - 不修改输入 args（fixture 条目存储保持原样，审计口径）；数组不做 items 级规范化（超出本期口径）。
 */
export function normalizeArgsWithDefaults(args: Record<string, unknown>, schema: unknown): Record<string, unknown> {
  if (!isRecord(schema) || !isRecord(schema.properties)) return args;
  const out: Record<string, unknown> = { ...args };
  for (const [key, propSchema] of Object.entries(schema.properties)) {
    if (!isRecord(propSchema)) continue;
    if (out[key] === undefined) {
      // 缺失键：仅当属性 schema 显式声明 default 时补齐（'default' in 判定兼容 default:null）。
      if ('default' in propSchema) {
        const def = propSchema.default;
        // 补齐的 default 若为对象且该属性有嵌套 properties → 递归补子级 default
        // （T8 Minor：与「已存在对象值」同口径；递归新建对象，不改 schema 里的 default 原对象）。
        out[key] = isRecord(def) && isRecord(propSchema.properties)
          ? normalizeArgsWithDefaults(def, propSchema)
          : def;
      }
    } else if (isRecord(out[key]) && isRecord(propSchema.properties)) {
      // 已存在的对象值：递归补齐嵌套缺失键（递归内部同样新建对象，不改输入）。
      out[key] = normalizeArgsWithDefaults(out[key], propSchema);
    }
  }
  return out;
}

/** 宽松解析 ISO 时间串为毫秒；无效或缺失返回 null。 */
function timeMs(value: string | undefined): number | null {
  if (!value) return null;
  const parsed = new Date(value).getTime();
  return Number.isNaN(parsed) ? null : parsed;
}

/**
 * offload args_summary 与 trace args JSON 前缀相容判定。
 * args_summary 是 JSON.stringify(args) 的头部截断（超长时末尾「…」）；去掉截断标记后，
 * trace args 的自然序 JSON 串应以该前缀开头。注意：此处用自然序（与 offload 序列化一致），
 * 而非 fixtureMatchKey 的键排序串——两者用途不同，不可混用。
 */
function argsPrefixCompatible(argsJson: string, argsSummary: string): boolean {
  const prefix = argsSummary.endsWith(TRUNCATION_MARKER) ? argsSummary.slice(0, -1) : argsSummary;
  return argsJson.startsWith(prefix);
}

/**
 * 从 trace 主源 + offload 补充捕获日志工具观测。
 * 只收 logToolNames 内工具；args 解析失败/缺失/非对象 → dropped；result 截断标 fidelity；
 * 截断条目尝试 offload 唯一 join 补全量；最后按 fixtureMatchKey 去重（full 优先，都 full 保持首条）。
 * 去重键与回放匹配同口径：带 toolSchemas 时先按 schema default 规范化 args 再算键
 * （稀疏与写满默认值的观测视为同键）；条目存储的 args 保持原样（审计）。
 */
export function captureLogFixtures(input: {
  traceTools: Array<{ name: string; success?: boolean | null; input_preview?: string; output_preview?: string; started_at?: string }>;
  offloadEntries: Array<{ tool: string; args_summary: string; result_text: string; stored_at: string }>;
  logToolNames: readonly string[];
  /** 可选 inputSchema 快照（与 fixture.tool_schemas 同源）；缺省不做默认值规范化（向后兼容）。 */
  toolSchemas?: Record<string, unknown>;
}): { entries: LogFixtureEntry[]; dropped: Array<{ tool: string; reason: string }> } {
  const logToolSet = new Set(input.logToolNames);
  const entries: LogFixtureEntry[] = [];
  const dropped: Array<{ tool: string; reason: string }> = [];
  const seenKeys = new Map<string, number>();

  for (const tool of input.traceTools) {
    // 非日志工具直接过滤（既不捕获也不计 dropped）。
    if (!logToolSet.has(tool.name)) continue;

    // args 主源＝input_preview；缺失/坏 JSON/非记录对象 → 完整 args 恢复不了，丢弃不降级。
    let args: Record<string, unknown>;
    try {
      const parsed: unknown = tool.input_preview ? JSON.parse(tool.input_preview) : undefined;
      if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) {
        dropped.push({ tool: tool.name, reason: 'args 不完整' });
        continue;
      }
      args = parsed as Record<string, unknown>;
    } catch {
      dropped.push({ tool: tool.name, reason: 'args 不完整' });
      continue;
    }

    // result 主源＝output_preview；缺失视为空观测（完整）；以「…」结尾判截断。
    const resultText = tool.output_preview ?? '';
    let fidelity: LogFixtureEntry['fidelity'] = resultText.endsWith(TRUNCATION_MARKER) ? 'truncated' : 'full';
    let finalResult = resultText;

    // offload 仅补超大（截断）结果：trace 已 full 时保持原结果（形状以 agent 实际所见为准，§8）。
    if (fidelity === 'truncated') {
      const argsJson = JSON.stringify(args);
      const startedMs = timeMs(tool.started_at);
      const candidates = input.offloadEntries.filter((off) => {
        if (off.tool !== tool.name) return false;
        if (!argsPrefixCompatible(argsJson, off.args_summary)) return false;
        // stored_at 是 eviction 落盘时刻（可能远晚于调用），只要求不早于 started_at，无上界；
        // 先后关系需两侧时间戳均可解析；started_at 缺失则无法确立，保守不补。
        if (startedMs === null) return false;
        const storedMs = timeMs(off.stored_at);
        if (storedMs === null) return false;
        return storedMs >= startedMs;
      });
      // 唯一命中才补；歧义（≥2）或无匹配（0）→ 保持 trace 截断版，不猜。
      if (candidates.length === 1) {
        finalResult = candidates[0]!.result_text;
        fidelity = 'full';
      }
    }

    // 同键去重：full 优先——已有 truncated 而新条 full 时替换；其余（都 full/都 truncated/新条更差）保持首条。
    // 键用规范化后 args 计算（与回放匹配同口径）；存储的 args 保持原样（审计）。
    const key = fixtureMatchKey(tool.name, normalizeArgsWithDefaults(args, input.toolSchemas?.[tool.name]));
    const entry: LogFixtureEntry = {
      tool: tool.name, args, result_text: finalResult, fidelity,
      ...(tool.success === false ? { is_error: true } : {}),
    };
    const existingIndex = seenKeys.get(key);
    if (existingIndex !== undefined) {
      if (entries[existingIndex]!.fidelity === 'truncated' && fidelity === 'full') {
        entries[existingIndex] = entry;
      }
      continue;
    }
    seenKeys.set(key, entries.length);
    entries.push(entry);
  }

  return { entries, dropped };
}
