// 幻觉率断言：无支撑关键断言为零，且 judge 未出错（judge_error 计入幻觉率分母）。
export default function (output, context) {
  const meta = context?.providerResponse?.metadata;
  if (!meta) {
    console.error('[幻觉断言] metadata 缺失');
    return false;
  }
  if (meta.judge_status === 'judge_error') {
    console.error(`[幻觉断言] judge_error：${meta.error ?? ''}`);
    return false;
  }
  // 规则门槛未过（skipped）的遍没有 judge 判定，不算幻觉（失败已在成功率侧体现）。
  if (meta.judge_status === 'skipped') return true;
  const claims = meta.unsupported_claims ?? [];
  if (claims.length > 0) {
    console.error(`[幻觉断言] ${claims.length} 条无支撑断言：${claims.map((c) => c.claim).join(' | ')}`);
    return false;
  }
  return true;
}
