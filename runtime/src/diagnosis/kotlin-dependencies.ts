import type { CallerStep } from './caller-discovery.js';
import type { Platform } from './source-binding.js';

/** Explicit imports supply bounded navigation hints, never resolved bindings.
 * The caller must pass only source pages backed by verified read observations. */
export class KotlinDependencies {
  private readonly imports = new Map<string, Map<string, Set<string>>>();
  private readonly searched = new Map<Platform, Set<string>>();

  next(platform:Platform, value:unknown, upstream?:string):CallerStep[] {
    const page = value as {path?:unknown;content?:unknown} | null;
    if (!page || typeof page.path!=='string' || !page.path.endsWith('.kt') ||
        typeof page.content!=='string') return [];
    const code = page.content.replace(/^\d+: ?/gm,'');
    // Mask comments and literals before looking for calls. Imports themselves
    // contain neither, so the same mask also prevents commented-out imports.
    const visible = code.replace(/\/\*[\s\S]*?\*\/|\/\/[^\n]*|"""[\s\S]*?"""|"(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'/g,
      match=>match.replace(/[^\n]/g,' '));
    const key = platform+'/'+page.path;
    const imports = this.imports.get(key) ?? new Map<string,Set<string>>();
    for (const match of visible.matchAll(/^[ \t]*import[ \t]+(?:[A-Za-z_]\w*\.)+([A-Za-z_]\w*)(?:[ \t]+as[ \t]+([A-Za-z_]\w*))?[ \t]*;?[ \t]*\r?$/gm)) {
      const alias=match[2] ?? match[1]!;
      const symbols=imports.get(alias) ?? new Set<string>();
      symbols.add(match[1]!);
      imports.set(alias,symbols);
    }
    this.imports.set(key,imports);
    const searched = this.searched.get(platform) ?? new Set<string>();
    this.searched.set(platform,searched);
    const result:CallerStep[] = [];
    for (const [alias,symbols] of imports) {
      if (!new RegExp('(?<![\\w.])'+alias+'\\s*\\(').test(visible)) continue;
      for (const symbol of symbols) {
        if (searched.size>=2) break;
        if (symbol===upstream || searched.has(symbol)) continue;
        searched.add(symbol);
        result.push({symbol,path:page.path,depth:0,dependency:true});
      }
    }
    return result;
  }
}
