import { readFile } from 'node:fs/promises';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parse } from 'yaml';
import type { SourceRouteModuleHint, SourceRouteTableComponent } from './source-scope-router.js';

export interface DefaultRouteTables {
  components?: SourceRouteTableComponent[];
  modules?: SourceRouteModuleHint[];
}

let cached: Promise<DefaultRouteTables> | null = null;

function candidatePaths(): string[] {
  const here = dirname(fileURLToPath(import.meta.url));
  return [
    ...(process.env.HARMONY_AGENT_ROUTE_TABLE ? [process.env.HARMONY_AGENT_ROUTE_TABLE] : []),
    resolve(here, '../../../route-tables/current.yaml'),
    resolve(process.cwd(), 'route-tables/current.yaml'),
    resolve(process.cwd(), '../route-tables/current.yaml'),
  ];
}

async function readDefaultRouteTables(): Promise<DefaultRouteTables> {
  for (const path of candidatePaths()) {
    try {
      const doc = parse(await readFile(path, 'utf8')) as {
        components?: Array<Record<string, unknown>>;
        modules?: Array<Record<string, unknown>>;
      } | null;
      if (!doc || typeof doc !== 'object') continue;
      const components = (Array.isArray(doc.components) ? doc.components : [])
        .filter((c) => c && typeof c.name === 'string')
        .map((c) => ({
          name: String(c.name),
          ...(typeof c.platform === 'string' ? { platform: c.platform } : {}),
          ...(typeof c.business === 'string' ? { business: c.business } : {}),
          ...(Array.isArray(c.pages) ? { pages: c.pages as SourceRouteTableComponent['pages'] } : {}),
        }));
      const modules = (Array.isArray(doc.modules) ? doc.modules : [])
        .filter((m) => m && typeof m.name === 'string') as SourceRouteModuleHint[];
      return { components, modules };
    } catch {
      // 尝试下一个候选路径；全部失败时回退为空表，不阻断诊断。
    }
  }
  return {};
}

export function loadDefaultRouteTables(): Promise<DefaultRouteTables> {
  if (!cached) cached = readDefaultRouteTables();
  return cached;
}
