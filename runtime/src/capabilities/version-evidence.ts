/** These are labels in user-supplied text, never independent log observations. */
export type VersionConflict = { reported: string; observed: string };
const VERSION = /(?<!\d)(?<!\d\.)v?(\d+\.\d+\.\d+(?:\.\d+)?)(?!\d|\.\d)/gi;
const SYSTEM = /(?:(?:OpenHarmony|HarmonyOS)\s*[-:=：]|(?:系统版本|OS版本|操作系统)\s*[:：=-]?)\s*$/i;
const REPORT = /(?:报障单?|工单|报修单?)(?:中|上)?\s*(?:填写|填报|记录|写的?|填的?|标注)?\s*(?:的?\s*(?:app|客户端|应用))?\s*(?:版本号?)?\s*(?:为|是|写的?|填写)?\s*[:：=]?\s*$/i;
const LOG = /(?:设备|留存|客户端|现场)?日志(?:摘要|中)?\s*(?:记录|显示|标注|里|为)?\s*(?:的?\s*实际)?\s*(?:运行)?\s*(?:app|客户端|应用)?\s*(?:版本号?)?\s*(?:为|是)?\s*[:：=]?\s*$/i;

export function appVersions(content: string) {
  const versions = new Set<string>();
  const reported = new Set<string>();
  const observed = new Set<string>();
  const builds = new Set<string>();
  let ambiguous = false;
  for (const match of content.matchAll(VERSION)) {
    const prefix = content.slice(Math.max(0,match.index - 52),match.index);
    if (SYSTEM.test(prefix)) {
      continue;
    }
    const value = match[1]!;
    versions.add(value);
    const plain = prefix.replace(/[*_`]/g,'');
    if (REPORT.test(plain)) reported.add(value);
    if (LOG.test(plain)) {
      const tail = content.slice(match.index+match[0].length,match.index+match[0].length+80);
      const build = tail.match(/^\s*(?:build|构建号?)\s*[:=：-]?\s*([a-z0-9][a-z0-9._-]*)/i);
      if (build) builds.add(build[1]!);
      if (/(?:可能|据说|假设|如果|不是|未确认|疑似|其他|另一|别的|历史)[^，。；\n]{0,28}$/.test(plain)
          || /^\s*(?:吗|[?？]|还是|或)/.test(tail)) ambiguous = true;
      observed.add(value);
    }
  }
  const [a] = reported, [b] = observed;
  const conflict = !ambiguous && versions.size === 2 && reported.size === 1 && observed.size === 1 && builds.size <= 1
    && a && b && a !== b && !/升级|降级|切换到|分别|对比|比较|两个设备|多台|另一个设备|勿切换|不要切换|只查报障|以工单为准/.test(content)
    ? { reported: a, observed: b } : undefined;
  return { versions:[...versions], conflict, observedBuild:builds.size === 1 ? [...builds][0]! : null, reported, observed };
}

export function versionAdvice(pair: VersionConflict): string {
  return '提问中报障填写 ' + pair.reported + '，日志摘要记录 ' + pair.observed +
    '。正文分别保留两个版本及来源，说明本次核对的是哪份源码。用户提供的摘要只能作为选择快照的线索。' +
    '区分本地必现与线上归因，只有实现、缺少线上触发观测时，针对线上根因判定证据不足。' +
    '工作区已绑定且题中给出相对路径时，直接用 read_project_file 并行读取指定文件，找不到再搜索。';
}

/** Check exact version tokens and detect explicit reversals. Other phrasings
 * still require semantic review. */
export function versionMismatch(answer: string, pair: VersionConflict): boolean {
  const values = new Set([...answer.matchAll(VERSION)].map(match => match[1]));
  if (!values.has(pair.reported) || !values.has(pair.observed)) return true;
  const labels = appVersions(answer);
  return labels.reported.has(pair.observed) && labels.observed.has(pair.reported)
    && !labels.reported.has(pair.reported) && !labels.observed.has(pair.observed);
}
