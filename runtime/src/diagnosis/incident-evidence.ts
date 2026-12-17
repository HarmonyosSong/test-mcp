import { createHash } from 'node:crypto';
import type { ObservationEntry } from './observations.js';

const FIELD = /(?<![\w.-])["']?(branch|reason[_-]?code|error[_-]?code|biz[_-]?code|http[_-]?code|status[_-]?code)["']?\s*[:=：]\s*["'\x60]?([a-z0-9_-]{1,80})(?=$|[\s"'\x60,;|}\])，。；、！？：）\p{Script=Han}]|[.](?:\s|$))/giu;
const NAMES = ['branch','reasonCode','errorCode','bizCode','httpCode','statusCode'];
function fields(text: string) {
  const values = new Map<string, Set<string>>();
  for (const match of text.matchAll(FIELD)) {
    const field = NAMES.find(name => name.toLowerCase() === match[1]!.replace(/[_-]/g,'').toLowerCase())!;
    const value = match[2]!;
    if (/^(?:null|unknown|undefined|none|[-_]+)$/i.test(value)) continue;
    const unique = values.get(field) ?? new Set();
    unique.add(createHash('sha256').update(field + '=' + value).digest('hex').slice(0,32));
    values.set(field, unique);
  }
  return values;
}

// Keep a digest only for fields with a single value shared by every row in
// this citation. Never parse a query, source file, nested event or model note
// as the observed record.
export function logFieldMetadata(rows: readonly unknown[]): Record<string, unknown> {
  let common: Map<string,string> | undefined;
  for (const row of rows) {
    let text: string;
    if (typeof row === 'string') text = row;
    else if (row && typeof row === 'object' && !Array.isArray(row)) {
      const source = '_source' in row ? row._source : row;
      if (!source || typeof source !== 'object' || Array.isArray(source)) return {};
      const parts = Object.entries(source).flatMap(([key,value]) => {
        if (/^(msg|message|content|log)$/i.test(key) && typeof value === 'string') return [value];
        if (!NAMES.some(name => name.toLowerCase() === key.replace(/[_-]/g,'').toLowerCase())) return [];
        return (typeof value === 'string' || typeof value === 'number') && /^[\w-]{1,80}$/.test(String(value))
          ? [key+'='+String(value)] : [];
      });
      text = parts.join(' ');
    } else return {};
    if (!text || text.length > 8192 || /[\r\n]|}\s*,\s*{/.test(text)) return {};
    const values = fields(text);
    if (!common) {
      common = new Map();
      for (const [field, hashes] of values) if (hashes.size === 1) common.set(field, [...hashes][0]!);
    } else {
      for (const [field,hash] of common) {
        const hashes = values.get(field);
        if (hashes?.size !== 1 || !hashes.has(hash)) common.delete(field);
      }
    }
    if (!common.size) return {};
  }
  return common?.size ? { log_field_hashes: Object.fromEntries(common) } : {};
}

// A direct restatement of a log field can be checked independently of the
// diagnosis. For comparisons or conditional code, leave meaning to review.
export function conflictingLogField(line: string, entries: readonly ObservationEntry[]) {
  const logs = entries.filter(entry => entry.kind === 'log');
  if (!logs.length || /假设|如果|若|例如|示例|伪代码|源码|代码中|条件为|排除|不是|并非|没有|未出现|未命中|不等于|对照|对比|可能|是否|待核实|[?？]/.test(line)) return;
  for (const [field,claims] of fields(line)) {
    if (claims.size !== 1) continue;
    const observed = logs.map(entry => {
      const hashes = entry.observation_context?.log_field_hashes;
      return hashes && typeof hashes === 'object' && !entry.observation_context?.truncated
        ? (hashes as Record<string,unknown>)[field] : undefined;
    });
    const actual = observed[0];
    if (typeof actual === 'string' && observed.every(value => value === actual) && !claims.has(actual)) {
      return field;
    }
  }
}

export function asksAboutMissingIncident(questions: readonly string[]) {
  for (let index = questions.length - 1; index >= 0; index--) {
    const text = questions[index]!.trim().split(/\n(?=\s*(?:ERROR|INFO|WARN|FATAL)\b)/,1)[0]!;
    if (/本地复现|最小复现|只问实现|只看实现|只问逻辑|只问源码|仅问实现/.test(text)) return false;
    if (/线上|现场|生产环境/.test(text) &&
        /原因|根因|为什么|导致|引起|归因|确认|确定|哪[个条]分支|结案|关单/.test(text) &&
        /(?:没有|缺少|无|未提供|缺乏)(?:任何|对应的?)?(?:现场|线上|设备|客户端)?(?:日志|调用栈|入参|请求|观测|记录)|只(?:有|提供了?)(?:弹窗|报错|提示|页面)?截图/.test(text)) return true;
    // Carry the gap only through a direct follow-up in the same active topic.
    if (!/^(?:继续|那|所以|刚才|现在|能否|可以|能不能|请继续|到底)/.test(text) ||
        /补充|更正|换个|另外|假设|实现|源码|逻辑|如果/.test(text)) return false;
  }
  return false;
}

export function assertsIncidentCause(text: string) {
  return text.split(/[。；！？\n]/).some(sentence =>
    !/无法|不能|不足以|未能|未确认|尚未|假设|如果|若|可能|待核实|不一定|不代表|不能排除|不确定|并非|是否|没有证据|需确认|需核实|不证明|未必|不能证明/.test(sentence) &&
    /(?:本次|这次|现场|线上|实际|已确认).{0,24}(?:命中|触发|进入|走了|导致|引起|造成)|(?:根因|直接原因)(?:就|正)?(?:是|为|[：:])/.test(sentence));
}
