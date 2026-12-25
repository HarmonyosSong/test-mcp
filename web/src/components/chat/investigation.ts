import type { ChatMessage, Investigation, FailureReason, ResolutionState } from '../../types';

export const reasonLabels: Record<FailureReason, string> = {
  unknown: '待复核', scope: '平台或版本错误', missing_evidence: '遗漏关键证据',
  reasoning: '原因判断错误', tool: '工具异常', communication: '表述不清',
};
export const resolutionLabels: Record<ResolutionState, string> = {
  unknown: '尚未确认', open: '未解决', resolved: '已解决',
};

const labels = {
  located: '已定位', probable: '可能定位', insufficient_evidence: '证据不足',
  tool_error: '工具异常', info_lookup: '信息查询',
};
export const hypothesisLabels = { pending: '待核实', supported: '有依据', rejected: '已排除' };
export const sourceLabels: Record<string, string> = { source: '源码', log: '日志', external: '协查' };

export function scopeText(scope: Partial<Investigation['scope']>) {
  const platforms: Record<string, string> = { harmony: 'HarmonyOS', android: 'Android', ios: 'iOS' };
  return [scope.platform && (platforms[scope.platform] ?? scope.platform), scope.version, scope.build && '构建 ' + scope.build]
    .filter(Boolean).join(' · ');
}

/** The receipt has its own scope and references, never the latest main answer's verdict. */
export function reviewDetails(message: ChatMessage): Investigation | undefined {
  const receipt = message.followup_evidence;
  if (!receipt) return message.investigation ?? undefined;
  const citations = new Set(message.content.replace(/```[\s\S]*?```/g, '').match(/\bev-[a-f0-9]{16}\b/g));
  return {
    question_id: receipt.question_id, scope: receipt.scope, verdict: null,
    validation: receipt.entries.length ? 'accepted' : 'degraded',
    evidence: receipt.entries.map(({ id, kind, source, location, source_context, observation_context }) => ({
      id, kind, source: source === 'compass:compass_followup' ? '服务端协查回执' : source,
      location: location && observation_context?.delivered_end_line
        ? location + '-' + observation_context.delivered_end_line : location,
      repository_id: source_context?.repository_id, commit: source_context?.resolved_commit, cited: citations.has(id),
    })),
    gaps: receipt.gaps, facts: [], hypotheses: [], next_checks: [], scope_changed: false,
  };
}

export function outcome(message: ChatMessage) {
  const info = message.investigation;
  if (message.status === 'failed' || info?.validation === 'interrupted') return '排查中断';
  if (message.status === 'streaming' || info?.validation === 'pending') return '排查中';
  if (info?.validation === 'degraded') return '结论待核实';
  if (info?.verdict) return labels[info.verdict];
  if (message.report) return labels[message.report.verdict];
  if (message.content.startsWith('【服务端协查结果】')) return '协查回执';
  return message.content.match(/判定\s*[:：]\s*(已定位|可能定位|证据不足|工具异常|信息查询)(?:\s*[（(]初步[）)])?/)?.[0].replace(/^判定\s*[:：]\s*/, '') ?? '回复已结束';
}

export function locationRange(entry: { location: string | null; end_line?: number }): string {
  if (!entry.location) return '';
  return typeof entry.end_line === 'number' && !/:\d+-\d+$/.test(entry.location)
    ? `${entry.location}-${entry.end_line}` : entry.location;
}

export function platformEvidence(info: Investigation, ids: string[]) {
  const selected = new Set(ids);
  const records = info.evidence.filter(item => selected.has(item.id) && item.kind === 'source');
  const citations = records.filter(item => item.cited).map(item => item.id);
  const label = citations.length ? '已引用' : records.length ? '已查阅，未引用' : '本轮无源码引用或新增观测';
  return { label, citations };
}

export function handoff(id: string, message: ChatMessage, question?: string) {
  const info = reviewDetails(message);
  const feedback = message.analysis_feedback;
  const cited = info?.evidence.filter(item => item.cited || info.fact_evidence?.some(ids => ids.includes(item.id))
    || info.hypotheses.some(h => h.evidence_ids?.includes(item.id))) ?? [];
  const text = message.content.replace(/!\[[^\]]*\]\([^)]*\)/g, '').trim();
  const brief = (s: string, limit: number) => s.length > limit ? s.slice(0, limit) + '…' : s;
  return [
    '【研发交接】' + outcome(message),
    feedback && '人工复核　' + ({ correct: '分析正确', vague: '分析模糊', failed: '分析失败' })[feedback.verdict],
    feedback?.failure_reason && feedback.verdict !== 'correct' && '分析偏差　' + reasonLabels[feedback.failure_reason],
    feedback?.actual_cause && '人工核实根因　' + feedback.actual_cause,
    feedback?.resolution_state && '解决状态　' + resolutionLabels[feedback.resolution_state],
    feedback?.resolution && '处理记录　' + feedback.resolution,
    question && '问题　' + brief(question, 240),
    info && scopeText(info.scope) && '范围　' + scopeText(info.scope),
    info?.scope_changed && '本轮调查范围有变化，请重新核实历史判断。',
    ...(info?.platforms?.map(p => {
      const { label, citations } = platformEvidence(info, p.evidence_ids);
      return [scopeText(p), label, citations.join('、')].filter(Boolean).join('　');
    }) ?? []),
    (feedback ? '原回答　' : '') + brief(message.report?.summary || text, 900),
    ...cited.map(e => ['依据', e.id, e.source, locationRange(e), e.repository_id, e.commit].filter(Boolean).join(' ')),
    ...info?.hypotheses.map(h => hypothesisLabels[h.status] + '　' + h.text) ?? [],
    ...(info?.gaps ?? message.report?.missing_information ?? []).map(gap => '待补　' + gap),
    ...info?.next_checks.map(check => '下一步　' + check) ?? [],
    '会话 ' + id + ' / 消息 ' + message.id,
  ].filter(Boolean).join('\n');
}
