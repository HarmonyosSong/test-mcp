export interface SourceSearchPage {
  matches?: unknown[];
  scanned_files?: number;
  unreadable_files?: number;
  truncated?: boolean;
  scan_limit_reached?: boolean;
  next_cursor?: string | null;
}

function readable(page: SourceSearchPage) {
  return typeof page.scanned_files === 'number' && Number.isSafeInteger(page.scanned_files) && page.scanned_files > 0 &&
    (page.unreadable_files === undefined || page.unreadable_files === 0);
}

export function searchHint(page: SourceSearchPage) {
  if (page.unreadable_files) return '部分文件读取失败，不能据此排除实现。请核对候选文件或明确说明缺口。';
  if (typeof page.scanned_files === 'number' && page.scanned_files === 0) {
    return '当前 file_glob 未匹配到任何可扫描文件（不等于目录内没有该代码，常见原因是 glob 只匹配了目录而未递归文件）。请改用真实子目录相对路径或省略 file_glob 重查，不要据此断言该端或该模块未实现。';
  }
  if (page.next_cursor) return '当前仅扫描了部分结果。即使本页为空，也可保持 target、query、file_glob 不变，将 next_cursor 作为 cursor 续查。';
  if (page.scan_limit_reached || page.truncated) return '检索范围不完整，请缩小 file_glob 核实。';
}

export function lastSearchPage(page: SourceSearchPage) {
  return readable(page) && page.next_cursor == null &&
    page.truncated === false && page.scan_limit_reached === false;
}

export function nextEmptyWindow(page: SourceSearchPage) {
  if (readable(page) && Array.isArray(page.matches) && !page.matches.length &&
      page.scan_limit_reached === true && page.truncated === false &&
      typeof page.next_cursor === 'string' && page.next_cursor.trim()) return page.next_cursor;
}

/** A terminal page alone says nothing about earlier windows. Keep the chain
 * local to this round, snapshot, literal and pattern. Never register a citation. */
export class EmptySearchCoverage {
  readonly routes = new Set<string>();
  private readonly pending = new Set<string>();

  observe(route: string, args: Record<string, unknown>, page: SourceSearchPage) {
    if (!Array.isArray(page.matches) || page.matches.length || !readable(page)) return;
    const key = (cursor: string) => JSON.stringify([route, args.query, args.file_glob ?? '**/*', cursor]);
    if (args.cursor != null && (typeof args.cursor !== 'string' || !this.pending.has(key(args.cursor)))) return;
    const next = nextEmptyWindow(page);
    if (next && next !== args.cursor) {
      this.pending.add(key(next));
    } else if (lastSearchPage(page) ||
        (args.cursor == null && page.next_cursor == null &&
         page.truncated === undefined && page.scan_limit_reached === undefined)) {
      // Older single-page tools expose only matches and scanned_files.
      this.routes.add(route);
    }
  }
}
