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
