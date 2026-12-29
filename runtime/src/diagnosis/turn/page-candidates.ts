import { createTool } from '@mastra/core/tools';
import { z } from 'zod';

import { loadDefaultRouteTables, type DefaultRouteTables } from '../route-table-defaults.js';
import type { SourceRouteModuleHint, SourceRouteTableComponent } from '../source-scope-router.js';

export type PageCandidatePlatform = 'harmony' | 'android' | 'ios';

export interface PageCandidateInput {
  title?: string;
  buttons?: string[];
  labels?: string[];
  tabs?: string[];
  query?: string;
  platform?: PageCandidatePlatform;
}

export interface PageCandidateItem {
  name: string;
  platform: string;
  component: string;
  route: string | null;
  source: string | null;
  module_id: string | null;
  summary: string;
  score: number;
  matched_clues: string[];
}

type IndexedPage = {
  key: string;
  name: string;
  nameLower: string;
  platform: string;
  component: string;
  route: string | null;
  source: string | null;
  summary: string;
  summaryLower: string;
  componentBusiness: string;
  moduleId: string | null;
  moduleNames: string[];
  moduleAliases: string[];
  moduleBusiness: string;
  aliases: string[];
};

const PLATFORM_ORDER: Record<string, number> = { harmony: 0, android: 1, ios: 2 };

const GENERIC_BUTTONS = new Set([
  '确定', '确认', '取消', '返回', '关闭', '保存', '提交', '完成', '我知道了', '好的', '好', '是', '否',
  '更多', '查看', '编辑', '删除', '分享', '下一步', '上一步', '立即', '收起', '展开', '知道了', '继续',
  '跳过', '重试', '刷新', '搜索', '全部', '其他', '设置', '帮助', '按钮', '点击', '图标',
]);

const GENERIC_TABS = new Set(['首页', '我的', '课程', '学习', '消息', '个人中心']);

function normalizeTerm(value: string): string {
  return value.trim().toLowerCase().replace(/\s+/g, '');
}

function meaningfulButton(value: string): string | null {
  const term = normalizeTerm(value);
  if (term.length < 2 || GENERIC_BUTTONS.has(term)) return null;
  return value.trim().replace(/\s+/g, '');
}

function queryTerms(query: string): string[] {
  const terms = query
    .split(/[\s,，、;；/|()（）\[\]【】]+/)
    .map((item) => normalizeTerm(item))
    .filter((item) => item.length >= 2);
  const whole = normalizeTerm(query);
  return whole.length >= 2 ? [whole, ...terms.filter((t) => t !== whole)] : terms;
}

function clipSummary(text: string, max: number): string {
  const normalized = text.replace(/\s+/g, ' ').trim();
  if (normalized.length <= max) return normalized;
  const slice = normalized.slice(0, max);
  const boundary = Math.max(slice.lastIndexOf('；'), slice.lastIndexOf(';'), slice.lastIndexOf('。'), slice.lastIndexOf('，'), slice.lastIndexOf(' '));
  return `${slice.slice(0, boundary >= max * 0.6 ? boundary : max).trim()}…`;
}

function includesTerm(haystackLower: string, needle: string): boolean {
  return haystackLower.includes(normalizeTerm(needle));
}

let cachedIndex: Promise<IndexedPage[]> | null = null;

function buildIndex(tables: DefaultRouteTables): IndexedPage[] {
  const byKey = new Map<string, IndexedPage>();
  const componentMap = new Map<string, SourceRouteTableComponent>();
  for (const component of tables.components ?? []) {
    if (component?.name) componentMap.set(`${component.platform ?? ''}:${component.name}`, component);
  }

  const attachModuleToPage = (platform: string, componentName: string, pageName: string): SourceRouteModuleHint | null => {
    for (const module of tables.modules ?? []) {
      const platformHint = module.platforms?.[platform];
      if (!platformHint) continue;
      const hit = (platformHint.pages ?? []).some((page) =>
        page?.name === pageName && (page.component === componentName || !page.component));
      if (hit) return module;
    }
    return null;
  };

  const upsert = (entry: IndexedPage) => {
    const existing = byKey.get(entry.key);
    if (!existing) {
      byKey.set(entry.key, entry);
      return;
    }
    byKey.set(entry.key, {
      ...existing,
      route: existing.route ?? entry.route,
      source: existing.source ?? entry.source,
      summary: existing.summary.length >= entry.summary.length ? existing.summary : entry.summary,
      summaryLower: existing.summary.length >= entry.summary.length ? existing.summaryLower : entry.summaryLower,
      componentBusiness: existing.componentBusiness || entry.componentBusiness,
      moduleId: existing.moduleId ?? entry.moduleId,
      moduleNames: [...new Set([...existing.moduleNames, ...entry.moduleNames])],
      moduleAliases: [...new Set([...existing.moduleAliases, ...entry.moduleAliases])],
      moduleBusiness: existing.moduleBusiness || entry.moduleBusiness,
      aliases: [...new Set([...existing.aliases, ...entry.aliases])],
    });
  };

  for (const module of tables.modules ?? []) {
    const moduleAliases = (module.aliases ?? []).filter((a): a is string => typeof a === 'string' && a.trim().length >= 2);
    const moduleNames = [module.name, module.id ?? ''].filter(Boolean);
    for (const [platform, hint] of Object.entries(module.platforms ?? {})) {
      const aliases = [...moduleAliases, ...(hint.aliases ?? []).filter((a): a is string => typeof a === 'string')];
      const business = hint.summary || module.business || '';
      for (const page of hint.pages ?? []) {
        if (!page?.name || !page.component) continue;
        const component = componentMap.get(`${platform}:${page.component}`);
        const summary = page.summary ?? page.role ?? '';
        upsert({
          key: `${platform}:${page.component}:${page.name}`,
          name: page.name,
          nameLower: page.name.toLowerCase(),
          platform,
          component: page.component,
          route: page.route ?? null,
          source: page.source ?? null,
          summary,
          summaryLower: summary.toLowerCase(),
          componentBusiness: component?.business ?? '',
          moduleId: module.id ?? null,
          moduleNames,
          moduleAliases: aliases,
          moduleBusiness: business,
          aliases: [],
        });
      }
    }
  }

  for (const component of tables.components ?? []) {
    const platform = component.platform ?? '';
    if (!platform || !component.name) continue;
    for (const page of component.pages ?? []) {
      if (!page?.name) continue;
      const mod = attachModuleToPage(platform, component.name, page.name);
      const pageAliases = (page.aliases ?? []).filter((a): a is string => typeof a === 'string' && a.trim().length >= 2);
      const summary = pageAliases.join('、');
      upsert({
        key: `${platform}:${component.name}:${page.name}`,
        name: page.name,
        nameLower: page.name.toLowerCase(),
        platform,
        component: component.name,
        route: page.route ?? null,
        source: page.source ?? null,
        summary,
        summaryLower: summary.toLowerCase(),
        componentBusiness: component.business ?? '',
        moduleId: mod?.id ?? null,
        moduleNames: mod ? [mod.name, mod.id ?? ''].filter(Boolean) : [],
        moduleAliases: mod
          ? [
            ...(mod.aliases ?? []).filter((a): a is string => typeof a === 'string'),
            ...(mod.platforms?.[platform]?.aliases ?? []).filter((a): a is string => typeof a === 'string'),
          ]
          : [],
        moduleBusiness: mod?.business ?? '',
        aliases: pageAliases,
      });
    }
  }

  return [...byKey.values()];
}

export async function defaultPageCandidateIndex(): Promise<IndexedPage[]> {
  if (!cachedIndex) {
    cachedIndex = loadDefaultRouteTables().then((tables) => buildIndex(tables));
  }
  return cachedIndex;
}

function scoreEntry(entry: IndexedPage, input: PageCandidateInput): { score: number; clues: string[] } {
  let score = 0;
  const clues: string[] = [];
  const add = (points: number, clue: string) => {
    score += points;
    if (clue && !clues.some((c) => c.toLowerCase() === clue.toLowerCase())) clues.push(clue);
  };

  const componentBusinessLower = entry.componentBusiness.toLowerCase();
  const moduleBusinessLower = entry.moduleBusiness.toLowerCase();

  if (input.title?.trim()) {
    const title = input.title.trim();
    const titleLower = normalizeTerm(title);
    if (titleLower) {
      if (entry.nameLower.includes(titleLower)) add(45, `标题~类名:${title}`);
      else if (title.length >= 2 && entry.summaryLower.includes(titleLower)) add(30, `标题~摘要:${title}`);
      if (entry.route && entry.route.toLowerCase().includes(titleLower)) add(25, `标题~路由:${title}`);
      if (entry.aliases.some((a) => a.toLowerCase() === titleLower)) add(35, `标题~别名:${title}`);
      if (entry.moduleNames.some((n) => normalizeTerm(n) === titleLower)
        || entry.moduleAliases.some((a) => normalizeTerm(a) === titleLower)) {
        add(16, `标题~模块:${title}`);
      }
    }
  }

  for (const rawButton of input.buttons ?? []) {
    const button = meaningfulButton(rawButton);
    if (!button) continue;
    if (entry.summaryLower.includes(normalizeTerm(button))) {
      add(14 + (button.length >= 4 ? 4 : 0), `按钮:${button}`);
    } else if (entry.nameLower.includes(button.toLowerCase())) {
      add(6, `按钮~类名:${button}`);
    } else if (componentBusinessLower.includes(normalizeTerm(button)) && normalizeTerm(button).length >= 3) {
      add(4, `按钮~组件:${button}`);
    }
  }

  for (const rawLabel of input.labels ?? []) {
    const label = meaningfulButton(rawLabel);
    if (!label) continue;
    if (entry.summaryLower.includes(normalizeTerm(label))) {
      add(8, `文案:${label}`);
    }
  }

  for (const rawTab of input.tabs ?? []) {
    const tab = normalizeTerm(rawTab);
    if (!tab) continue;
    if (GENERIC_TABS.has(tab)) {
      if (entry.moduleNames.some((n) => normalizeTerm(n) === tab)) add(3, `Tab:${rawTab.trim()}`);
      continue;
    }
    if (entry.moduleNames.some((n) => normalizeTerm(n) === tab) || entry.moduleAliases.some((a) => normalizeTerm(a) === tab)) {
      add(10, `Tab~模块:${rawTab.trim()}`);
    } else if (entry.summaryLower.includes(tab)) {
      add(6, `Tab:${rawTab.trim()}`);
    }
  }

  if (input.query?.trim()) {
    for (const term of queryTerms(input.query)) {
      if (entry.moduleAliases.some((a) => normalizeTerm(a) === term) || entry.moduleNames.some((n) => normalizeTerm(n) === term)) {
        add(14, `模块:${term.slice(0, 20)}`);
        break;
      }
    }
    for (const term of queryTerms(input.query).slice(1)) {
      if (moduleBusinessLower.includes(term)) add(10, `模块业务:${term.slice(0, 16)}`);
      else if (componentBusinessLower.includes(term) && term.length >= 3) add(6, `组件业务:${term.slice(0, 16)}`);
      if (entry.summaryLower.includes(term)) add(6, `摘要:${term.slice(0, 16)}`);
      if (entry.nameLower.includes(term) && /^[a-z0-9_]+$/.test(term)) add(8, `类名:${term}`);
    }
  }

  return { score, clues: clues.slice(0, 8) };
}

export function selectPageCandidates(
  index: readonly IndexedPage[],
  input: PageCandidateInput,
  limit = 5,
): PageCandidateItem[] {
  const scored = index
    .filter((entry) => !input.platform || entry.platform === input.platform)
    .map((entry) => ({ entry, ...scoreEntry(entry, input) }))
    .filter((item) => item.score > 0)
    .sort((left, right) =>
      right.score - left.score
      || (PLATFORM_ORDER[left.entry.platform] ?? 9) - (PLATFORM_ORDER[right.entry.platform] ?? 9)
      || left.entry.name.localeCompare(right.entry.name));

  const chosen: typeof scored = [];
  const chosenKeys = new Set<string>();
  const take = (item: (typeof scored)[number]) => {
    if (chosen.length >= limit || chosenKeys.has(item.entry.key)) return;
    chosen.push(item);
    chosenKeys.add(item.entry.key);
  };

  if (!input.platform) {
    for (const item of scored.slice(0, 3)) take(item);
    const representedPlatforms = new Set(chosen.map((item) => item.entry.platform));
    for (const item of scored) {
      if (chosen.length >= limit) break;
      if (!representedPlatforms.has(item.entry.platform)) {
        take(item);
        representedPlatforms.add(item.entry.platform);
      }
    }
  }
  for (const item of scored) {
    if (chosen.length >= limit) break;
    take(item);
  }

  return chosen.map(({ entry, score, clues }) => ({
    name: entry.name,
    platform: entry.platform,
    component: entry.component,
    route: entry.route,
    source: entry.source,
    module_id: entry.moduleId,
    summary: entry.summary ? clipSummary(entry.summary, 200) : clipSummary(entry.componentBusiness, 140),
    score,
    matched_clues: clues,
  }));
}

export function createMatchPageCandidatesTool() {
  return createTool({
    id: 'match_page_candidates',
    description:
      '按界面文字线索匹配三端候选页面（本地路由表 + 模块 Ontology 摘要毫秒级打分，不读源码）。' +
      '把截图里识别到的页面标题 title、特色按钮 buttons、界面文案 labels、底部 Tab tabs、业务关键词 query 与可选 platform 传入，' +
      '返回按匹配分排序的候选页面（类名、组件、route、职责摘要、命中线索）。',
    inputSchema: z.object({
      title: z.string().max(60).optional(),
      buttons: z.array(z.string().max(40)).max(20).optional(),
      labels: z.array(z.string().max(60)).max(30).optional(),
      tabs: z.array(z.string().max(30)).max(10).optional(),
      query: z.string().max(120).optional(),
      platform: z.enum(['harmony', 'android', 'ios']).optional(),
    }),
    execute: async (input) => {
      const index = await defaultPageCandidateIndex();
      const candidates = selectPageCandidates(index, input, 5);
      return {
        count: candidates.length,
        candidates,
      };
    },
  });
}
