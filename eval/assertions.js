// 成功率断言：judge 判定结论与 gold 一致。
// 集成事实：本版本 promptfoo 的 javascript 断言只接受 boolean/number 返回值。
export default function (output, context) {
  const meta = context?.providerResponse?.metadata;
  if (!meta) {
    console.error('[success 断言] metadata 缺失');
    return false;
  }
  if (meta.judge_status === 'judge_error') {
    console.error(`[success 断言] judge_error：${meta.error ?? ''}`);
    return false;
  }
  if (meta.judge_status === 'skipped') {
    console.error(`[success 断言] 规则门槛未过：${(meta.rule_failures ?? []).join('；')}`);
    return false;
  }
  return meta.success === true;
}
