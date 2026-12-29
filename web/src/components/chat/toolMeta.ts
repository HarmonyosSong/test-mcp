export interface ToolActionInfo {
  title: string;
  group: 'source' | 'log' | 'data' | 'consult' | 'context' | 'other';
}

const EXACT_TOOL_ACTIONS: Record<string, ToolActionInfo> = {
  ontology_map: { title: '查看模块地图与代码菜单', group: 'source' },
  ontology_read: { title: '按方法读取源码', group: 'source' },
  match_page_candidates: { title: '匹配截图候选页面', group: 'source' },
  read_uploaded_image: { title: '查看用户上传的图片', group: 'source' },
  read_project_file: { title: '读取源码文件', group: 'source' },
  search_project_text: { title: '搜索代码文本', group: 'source' },
  list_project_files: { title: '列出项目文件', group: 'source' },
  get_symbol_menu: { title: '解析代码方法菜单', group: 'source' },
  snapshot_file_index: { title: '读取全量文件索引', group: 'source' },
  search_code_symbols: { title: '搜索代码符号', group: 'source' },
  get_code_outline: { title: '查看代码大纲', group: 'source' },
  trace_code_path: { title: '追踪函数调用路径', group: 'source' },
  search_code_index: { title: '搜索代码目录索引', group: 'source' },
  load_business_context: { title: '读取业务背景说明', group: 'source' },
  prepare_source: { title: '绑定源码版本快照', group: 'source' },
  prepare_h5_source: { title: '绑定 H5 页面源码', group: 'source' },
  decompile_binary: { title: '反编译二进制包', group: 'source' },
  parse_hilog: { title: '解析鸿蒙系统日志', group: 'log' },
  read_evidence: { title: '读取外置证据片段', group: 'context' },
  load_skill: { title: '加载工具使用手册', group: 'context' },
  record_investigation: { title: '更新排查记录', group: 'context' },
  query: { title: '查询服务端日志', group: 'log' },
  cloud_search: { title: '搜索云日志（SLS）', group: 'log' },
  search_both_logs: { title: '并行搜索两侧日志', group: 'log' },
  dsl_search: { title: 'DSL 语法查询日志', group: 'log' },
  count: { title: '统计日志条数', group: 'log' },
  cloud_count: { title: '统计云日志条数', group: 'log' },
  list_services: { title: '列出日志服务', group: 'log' },
  search_services: { title: '查找日志服务', group: 'log' },
  find_services: { title: '查找日志服务', group: 'log' },
  cloud_topics: { title: '列出云日志主题', group: 'log' },
  cloud_collections: { title: '列出云日志项目库', group: 'log' },
  get_fields: { title: '查看日志字段', group: 'log' },
  cloud_fields: { title: '查看云日志字段', group: 'log' },
  get_storage_type: { title: '查看日志存储类型', group: 'log' },
  log_context: { title: '读取日志上下文', group: 'log' },
  cloud_context: { title: '读取云日志上下文', group: 'log' },
  consult_compass: { title: '向服务端 Agent 同步协查', group: 'consult' },
  request_compass_followup: { title: '发起服务端后台协查', group: 'consult' },
  consult: { title: '发起外部协查', group: 'consult' },
  lookup_learner: { title: '查询学员信息', group: 'data' },
  lookup_learner_profile: { title: '查询学员档案', group: 'data' },
  get_simulation_login_token: { title: '获取模拟登录凭据', group: 'data' },
};

export function toolActionInfo(tool: string): ToolActionInfo {
  const exact = EXACT_TOOL_ACTIONS[tool];
  if (exact) return exact;
  if (tool.startsWith('cloud_')) return { title: '云日志查询操作', group: 'log' };
  if (tool.includes('log') || tool.includes('sls')) return { title: '日志查询操作', group: 'log' };
  if (tool.startsWith('search_')) return { title: '检索数据', group: 'data' };
  if (tool.startsWith('query_')) return { title: '查询数据', group: 'data' };
  if (tool.startsWith('list_')) return { title: '列出资源列表', group: 'data' };
  if (tool.startsWith('get_') || tool.startsWith('read_')) return { title: '读取信息', group: 'data' };
  return { title: '调用工具', group: 'other' };
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

export function parseArgsLoose(raw?: string | null): Record<string, unknown> {
  if (!raw) return {};
  try {
    const parsed: unknown = JSON.parse(raw);
    if (isRecord(parsed)) return parsed;
  } catch {
    // Truncated JSON summary: extract leading well-known keys below.
  }
  return {};
}

export function extractStringField(raw: string | null | undefined, key: string): string | undefined {
  if (!raw) return undefined;
  const re = new RegExp(`"${key.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}"\\s*:\\s*"((?:\\\\.|[^"\\\\])*)"`);
  const match = re.exec(raw);
  if (!match) return undefined;
  try {
    return JSON.parse(`"${match[1]}"`) as string;
  } catch {
    return match[1];
  }
}

export function extractNumberField(raw: string | null | undefined, key: string): number | undefined {
  if (!raw) return undefined;
  const re = new RegExp(`"${key}"\\s*:\\s*(\\d+)`);
  const match = re.exec(raw);
  if (!match) return undefined;
  const n = Number(match[1]);
  return Number.isSafeInteger(n) ? n : undefined;
}

function fileBase(path: string): string {
  const parts = path.split('/');
  return parts.at(-1) || path;
}

function shortText(text: string, max = 64): string {
  const clean = text.replace(/\s+/g, ' ').trim();
  return clean.length > max ? `${clean.slice(0, max - 1)}…` : clean;
}

export function platformLabel(platform?: string | null): string {
  if (platform === 'harmony') return '鸿蒙';
  if (platform === 'android') return '安卓';
  if (platform === 'ios') return 'iOS';
  if (platform === 'web' || platform === 'h5') return 'H5/前端';
  return platform || '';
}

export function toolArgumentSubtitle(
  tool: string,
  stepSummary: string,
  argumentsSummary?: string | null,
): string {
  const args = parseArgsLoose(argumentsSummary);
  const str = (key: string) => (typeof args[key] === 'string' ? (args[key] as string) : extractStringField(argumentsSummary, key));
  const num = (key: string) => (typeof args[key] === 'number' ? (args[key] as number) : extractNumberField(argumentsSummary, key));
  const fallbackSummary = () => {
    const cleaned = (stepSummary || '').replace(/^调用\s+\S+\s*/, '').trim();
    return shortText(cleaned || toolArgumentFallbackLabel(tool), 72);
  };

  if (tool === 'match_page_candidates') {
    const title = str('title');
    const query = str('query');
    const buttons = Array.isArray(args.buttons) ? args.buttons.filter((b): b is string => typeof b === 'string') : [];
    const platform = str('platform');
    const head = title ? `标题「${title}」` : query ? `关键词「${query}」` : buttons.length ? `按钮「${buttons.slice(0, 2).join('、')}」` : '界面文字线索';
    return shortText(`${platform ? `${platformLabel(platform)} · ` : ''}${head}`, 72);
  }

  if (tool === 'read_uploaded_image') {
    const id = str('attachment_id');
    return id ? `重看用户图片 ${id.slice(0, 8)}…` : '按 ID 重新读取用户图片';
  }

  if (tool === 'ontology_map') {
    const page = str('page');
    const query = str('query');
    const paths = Array.isArray(args.paths) ? args.paths : undefined;
    if (page) return shortText(`页面方法菜单：${page}`);
    if (query) return shortText(`查找类/文件菜单：${query}`);
    if (paths) return `解析 ${paths.length} 个文件的 AST 方法菜单`;
    const rel = str('relative_path');
    if (rel) return shortText(`文件菜单：${fileBase(rel)}`);
    return '模块精选页面地图与 AST 方法概览';
  }

  if (tool === 'ontology_read') {
    if (Array.isArray(args.items) && args.items.length) {
      const items = args.items.filter(isRecord);
      const symbols = items.flatMap((item) => Array.isArray(item.symbols) ? item.symbols.filter((s): s is string => typeof s === 'string') : []);
      const pages = items.map((item) => (typeof item.page === 'string' && item.page ? item.page : (typeof item.relative_path === 'string' ? fileBase(item.relative_path) : ''))).filter(Boolean);
      if (symbols.length) {
        const head = symbols.slice(0, 2).map((s) => shortText(s, 24)).join('、');
        return shortText(`${symbols.length} 个方法：${head}${symbols.length > 2 ? ' 等' : ''}`, 68);
      }
      if (pages.length) return shortText(`读取页面：${[...new Set(pages)].slice(0, 3).join('、')}`, 68);
    }
    const pagesArg = Array.isArray(args.pages) ? args.pages.filter((p): p is string => typeof p === 'string') : undefined;
    if (pagesArg?.length) return shortText(`读取页面核心方法：${pagesArg.slice(0, 3).join('、')}`, 68);
    const rel = str('relative_path');
    if (rel) {
      const start = num('start_line');
      const end = num('end_line');
      const range = start ? `:${start}${end ? `-${end}` : ''}` : '';
      return shortText(`读取代码区间：${fileBase(rel)}${range}`);
    }
    return fallbackSummary();
  }

  if (tool === 'read_project_file') {
    const rel = str('relative_path') || str('path');
    const start = num('start_line');
    const end = num('end_line');
    const ranges = Array.isArray(args.additional_ranges) ? args.additional_ranges.length : 0;
    if (rel) {
      const range = start ? `:${start}${end ? `-${end}` : ''}` : '';
      return shortText(`${fileBase(rel)}${range}${ranges ? `（另加 ${ranges} 段）` : ''}`);
    }
    return fallbackSummary();
  }

  if (tool === 'search_project_text') {
    const query = str('query');
    const glob = str('file_glob');
    const target = str('target');
    const parts: string[] = [];
    if (query) parts.push(`关键词「${shortText(query, 36)}」`);
    if (glob && glob !== '**/*') parts.push(`范围 ${shortText(glob, 32)}`);
    if (target && target !== 'incident') parts.push(platformLabel(target) || target);
    if (parts.length) return shortText(parts.join(' · '), 76);
    return fallbackSummary();
  }

  if (tool === 'list_project_files') {
    const pattern = str('pattern');
    return pattern ? shortText(`匹配 ${pattern}`) : '列出快照内项目文件';
  }

  if (tool === 'prepare_source' || tool === 'prepare_h5_source') {
    const platform = platformLabel(str('platform'));
    const version = str('version') || '最新包';
    const form = str('form_factor') === 'pad' ? '平板' : str('form_factor') === 'phone' ? '手机' : '';
    return shortText([platform, version, form].filter(Boolean).join(' · ') || '绑定源码快照');
  }

  if (tool === 'load_skill') {
    const name = str('name');
    return name ? shortText(`手册：${name}`) : fallbackSummary();
  }

  if (tool === 'decompile_binary') {
    const bin = str('binary_path') || str('path') || str('package_name') || str('artifact');
    return bin ? shortText(bin.split('/').at(-1) || bin) : fallbackSummary();
  }

  const logInfo = toolActionInfo(tool);
  if (logInfo.group === 'log') {
    const query = str('query') || str('keyword') || str('dsl');
    const service = str('service') || str('service_id') || str('topic');
    const time = str('time') || str('time_range');
    const parts: string[] = [];
    if (query) parts.push(`条件「${shortText(query, 28)}」`);
    if (service) parts.push(shortText(service, 24));
    if (time) parts.push(shortText(time, 20));
    if (parts.length) return shortText(parts.join(' · '), 76);
  }

  const kv: string[] = [];
  for (const [k, v] of Object.entries(args)) {
    if (v == null || k === 'target' || k === 'cursor') continue;
    if (typeof v === 'string' || typeof v === 'number') {
      kv.push(`${k}=${shortText(String(v), 24)}`);
      if (kv.length >= 2) break;
    }
  }
  if (kv.length) return shortText(kv.join(' · '), 72);
  return fallbackSummary();
}

function toolArgumentFallbackLabel(tool: string): string {
  const info = toolActionInfo(tool);
  return info.title === '调用工具' ? tool : info.title;
}
