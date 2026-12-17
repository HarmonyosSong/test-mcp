import { LOG_PROJECTION_HEADER } from './log-projection.js';

function record(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === 'object' && !Array.isArray(value);
}

function complete(value: unknown): value is Record<string, unknown> {
  if (!record(value) || value.error || value.isError || value.ok === false) return false;
  if (Array.isArray(value.partial_failures) && value.partial_failures.length) return false;
  if (value.truncated === true || (record(value.truncated) && Object.values(value.truncated).some(Boolean))) return false;
  return true;
}

// Only consume explicit coverage metadata. A display string cannot establish
// successful coverage, clear an earlier gap or prove the absence of an event.
function projectedLogGap(text: string, cloudRequested: boolean): boolean {
  if (!text.startsWith(LOG_PROJECTION_HEADER + '\n') || !text.includes('\n> 投影说明：')) return false;
  for (const line of text.split('\n')) {
    if (!line.startsWith('- ')) continue;
    if (/^- (?:logcenter\.|cloud\.)?partial_failures\.\d+\.(?:side|error)(?:\.|:)/.test(line)
        || /^- (?:logcenter\.|cloud\.)?truncated(?:\.\w+)?: (?:true|[1-9]\d*)$/.test(line)
        || line === '- logcenter.scanned_services: 0' || line === '- logcenter: null'
        || (cloudRequested && (line === '- cloud.scanned_topics: 0' || line === '- cloud: null'))) return true;
  }
  return false;
}

export function incompleteLogResult(name: string, args: Record<string, unknown>, value: unknown): boolean {
  if (typeof value === 'string') return projectedLogGap(value, args.cloud != null);
  if (!complete(value)) return true;
  if (name === 'search_both_logs') {
    return !complete(value.logcenter) || !(Number(value.logcenter.scanned_services) > 0)
      || (args.cloud != null && (!complete(value.cloud) || !(Number(value.cloud.scanned_topics) > 0)));
  }
  return name === 'cloud_search' && typeof value.progress === 'string' && value.progress !== 'Complete';
}

const LOG_GAP = '部分日志查询失败或结果不完整，请核实查询范围。';

/** Live calls supply raw results. A recorded call may already be projected. */
export class ResultCoverage {
  private readonly center = new Set<string>();
  private readonly cloud = new Set<string>();
  private readonly incomplete = new Set<string>();
  get logIncomplete(): boolean { return this.incomplete.size > 0; }
  readonly gaps = new Set<string>();
  followup = false;
  consulted = false;

  observe(name: string, args: Record<string, unknown>, value: unknown): void {
    if (name === 'request_compass_followup' && record(value)) {
      if (value.status === 'started') this.followup = true;
      if (['busy', 'budget_exhausted', 'unavailable'].includes(String(value.status))) {
        this.gaps.add('本轮未能发出后台协查，缺少服务端回执。');
      }
    }
    if (name === 'consult_compass' && record(value) && value.status === 'completed') {
      if (complete(value) && typeof value.conclusion === 'string' && value.conclusion.trim()) this.consulted = true;
      else this.gaps.add('服务端协查结果不完整，请核实完整结论。');
    }
    if (!['search_both_logs', 'query', 'cloud_search', 'dsl_search'].includes(name)) return;
    const aggregate = name === 'search_both_logs';
    const request = JSON.stringify([name, args], (_key, value) => record(value)
      ? Object.fromEntries(Object.entries(value).sort(([a], [b]) => a.localeCompare(b))) : value);
    if (incompleteLogResult(name, args, value)) {
      this.incomplete.add(request);
      this.gaps.add(LOG_GAP);
      return;
    }
    if (!record(value) || (!aggregate && !Array.isArray(name === 'dsl_search' ? value.hits : value.logs))) return;
    this.incomplete.delete(request);
    if (!this.logIncomplete) this.gaps.delete(LOG_GAP);
    if (name === 'dsl_search') return;
    const uid = String(args.query ?? '').trim();
    if (!/^\d{1,10}$/.test(uid)) return;
    const time = String(args.time ?? '15m').trim();
    const key = uid + '/' + time;
    if (aggregate) {
      const query = record(args.cloud) ? String(args.cloud.query ?? '').trim() : '';
      if (record(value.logcenter) && Number(value.logcenter.scanned_services) > 0) this.center.add(key);
      if (record(args.cloud) && record(value.cloud) && Number(value.cloud.scanned_topics) > 0
        && (!query || query === '*' || query === uid)) this.cloud.add(key);
    } else if (Array.isArray(value.logs)) {
      (name === 'query' ? this.center : this.cloud).add(key);
    }
  }

  covers(text: string): boolean {
    const uid = text.match(/\buid\s*[:：=]?\s*(\d+)\b/i)?.[1];
    const days = Number(text.match(/(?:最近|近)\s*([37])\s*天/)?.[1] ?? 3);
    return [...this.center].some(key => {
      const [id, time] = key.split('/');
      const duration = /^(\d+)([dhm])$/.exec(time ?? '');
      if (!duration || !this.cloud.has(key) || (uid && id !== uid)) return false;
      return Number(duration[1]) * (duration[2] === 'd' ? 1440 : duration[2] === 'h' ? 60 : 1) >= days * 1440;
    });
  }
}
