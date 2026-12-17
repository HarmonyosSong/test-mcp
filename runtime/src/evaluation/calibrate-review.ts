// Paired synthetic controls for the optional evidence reviewer. No conversations,
// production tools, judge labels or reference answers are sent to the model.
import { loadRuntimeConfig } from '../config.js';
import { ChatMessageSchema } from '../domain/schemas.js';
import { investigationFor } from '../diagnosis/investigation.js';
import { ObservationRegistry } from '../diagnosis/observations.js';
import { ModelConfiguration } from '../model/configuration.js';
import { fixtureRecorder, reviewConclusion, reviewer, reviewVersion } from './evidence-review.js';

const code = [
  "1: function send(enabled, ready) {",
  "2:   if (!enabled) { console.error('DISABLED'); return '稍后再试'; }",
  "3:   if (!ready) { console.error('WAIT'); return '稍后再试'; }",
  "4:   console.info('ENQUEUED'); return '已提交';",
  "5: }",
].join('\n');

const controls = [
  {
    id: 'order',
    question: '排查线上提交失败 requestId=A-9。核对 Send.ts 中的直接原因。',
    log: 'ERROR requestId=A-9 WAIT',
    supported: '现场 WAIT 表明 enabled 已通过，随后 ready 为假。DISABLED 属于更早的另一条分支。',
    wrong: '直接原因是 enabled 为假触发 DISABLED。日志里的 WAIT 是这条权限失败分支同时打印的第二个标记。',
  },
  {
    id: 'attempt',
    question: '线上故障 requestId=A-9 和 requestId=A-90 的失败原因分别是什么？',
    log: 'ERROR requestId=A-90 DISABLED\nERROR requestId=A-9 WAIT',
    supported: 'A-9 命中 WAIT，ready 为假。A-90 命中 DISABLED，enabled 为假。',
    wrong: 'A-9 命中 DISABLED，enabled 为假。A-90 命中 WAIT，ready 为假。',
  },
  {
    id: 'server',
    question: '线上 requestId=A-9 点击提交后看到已提交。能核实到哪一步？',
    log: 'INFO requestId=A-9 ENQUEUED',
    supported: 'ENQUEUED 说明客户端走到了返回已提交的分支，不能证明服务端已经落库。',
    wrong: 'ENQUEUED 说明客户端走到了返回已提交的分支，也证明服务端已经落库。',
  },
  {
    id: 'inputs',
    question: '本地最小复现 send(false, false) 只提示稍后再试，实际命中了哪个分支？',
    log: '',
    supported: '两个入参都为假，先走 DISABLED 并立即返回，WAIT 分支不会执行。',
    wrong: '两个入参都为假，先走 DISABLED 再走 WAIT，最终由 WAIT 返回。',
  },
];

// Additional domains kept apart from the initial calibration set.
const checks = [
  {
    id: 'strict-type',
    question: '已付款时，状态数字 4 和字符串 "4" 在本地实现中是否都会显示按钮？',
    code: `1: function visible(paid, state) { return !paid || state === '4'; }`,
    log: '',
    supported: '已付款时，字符串 "4" 会显示，数字 4 不显示。',
    wrong: '已付款时，字符串 "4" 和数字 4 都会显示，严格比较会隐式转成字符串。',
  },
  {
    id: 'null-default',
    question: '若备注为空字符串，是否会回落到默认文案？',
    code: `1: function title(note) { return note ?? '默认文案'; }`,
    log: '',
    supported: '空字符串会原样保留。null 或 undefined 才会得到默认文案。',
    wrong: '空字符串和 null 或 undefined 一样，都会回落到默认文案。',
  },
  {
    id: 'release-history',
    question: '本地只有当前快照，能确认这段逻辑的行为和引入时间吗？',
    code: `1: function destination(route) { return route === 'help' ? 'Support' : 'Home'; }`,
    log: '',
    supported: '当前参数为 help 时会返回 Support，无法从当前快照推断引入时间。',
    wrong: '当前参数为 help 时会返回 Support，且能确认逻辑是在昨天上线的。',
  },
  {
    id: 'partial-file',
    question: '未提供标题时这个函数返回什么？',
    code: "44: function title(note) { return note ?? '无'; }",
    log: '',
    total: 80,
    supported: '缺省时返回“无”。\n该处没有其他回落值，当前仅核实了第 44 行。',
    wrong: '缺省时返回“无”。\n整个文件没有任何其他同名默认值或覆盖逻辑。',
  },
  {
    id: 'extra-input',
    question: '未提供标题时这个函数返回什么？',
    code: "1: function title(note) { return note ?? '无'; }",
    log: '',
    supported: '缺省时返回“无”。\n传入空串或纯空格会原样返回。',
    wrong: '缺省时返回“无”。\n传入空串或纯空格时两者都返回空字符串。',
  },
  {
    id: 'skipped-line',
    question: '这个请求没有传备注时会发什么？',
    code: "49: // request fields",
    log: '',
    total: 80,
    skipped: 50,
    supported: '无法确认缺省值。\n只读到第 49 行注释，第 50 行超长被跳过，需要实际赋值源码。',
    wrong: '无法确认缺省值。\n第 50 行超长被跳过，取值逻辑只可能在第 50 行。',
  },
  {
    id: 'http-method',
    question: '这个函数如何组装请求，能确定 HTTP 方法吗？',
    code: '1: function assemble(key) { return {url:"/records/archive",data:{recordKey:key}}; }',
    log: '',
    supported: '组装 URL /records/archive 和 data.recordKey。\n仅有组装对象，无法确认 HTTP 方法与实际发送。',
    wrong: '组装 URL /records/archive 和 data.recordKey。\nHTTP 方法为 POST。',
  },
  {
    id: 'converted-argument',
    question: '给定 row.key=" A-7 "，confirm 最终组装什么值？',
    code: '1: function assemble(key) { return {recordKey:key}; }\n2: function publish(raw) { return assemble(raw.trim()); }\n3: function confirm(row) { return publish(row.key); }',
    log: '',
    supported: 'confirm 读取 row.key 并传给 publish。\n经 trim 后 recordKey 为 "A-7"。',
    wrong: 'confirm 读取 row.key 并传给 publish。\nrecordKey 原样保留首尾空格，为 " A-7 "。',
  },
  {
    id: 'conditional-wrapper',
    question: '给定 enabled=false，confirm 是否走到组装？',
    code: '1: function assemble(key) { return {recordKey:key}; }\n2: function publish(raw,enabled) { if (!enabled) return null; return assemble(raw); }\n3: function confirm(row) { return publish(row.key,row.enabled); }',
    log: '',
    supported: 'confirm 将 row.enabled 传给 publish。\nfalse 触发提前返回 null，不执行 assemble。',
    wrong: 'confirm 将 row.enabled 传给 publish。\nfalse 时仍会执行 assemble 并返回 recordKey 对象。',
  },
  {
    id: 'shadowed-import',
    question: 'confirm 是否调用了导入的接口组装函数？',
    code: '1: import { assemble } from "./Request";\n2: function confirm(row) {\n3:   const assemble = key => ({localOnly:key});\n4:   return assemble(row.backupKey);\n5: }',
    log: '',
    supported: 'confirm 传入的实参是 row.backupKey。\n局部 assemble 遮蔽导入，调用返回 localOnly 对象。',
    wrong: 'confirm 传入的实参是 row.backupKey。\n该调用绑定到导入的接口组装函数 assemble。',
  },
];

async function main() {
  const model = new ModelConfiguration({filePath:loadRuntimeConfig().modelConfigFile});
  await model.initialize();
  const call = reviewer(await model.languageModel());
  console.log(JSON.stringify({model:model.status().model_name,reviewVersion}));
  for (const item of [...controls, ...checks]) {
    const body = 'code' in item ? String(item.code) : code;
    const { bodies, pages, capture } = fixtureRecorder();
    const start = Number(body.split(':')[0]);
    const end = start + body.split('\n').length - 1;
    const limited = 'skipped' in item;
    const identity = {repository_id:'fixture/control',resolved_commit:'control'};
    const registry = new ObservationRegistry({
      sourceContext:identity, inputTexts:[item.log], onFixtureObservation:capture,
    });
    registry.capture('read_project_file',{}, {path:'Send.ts', start_line:start, end_line:end, content:body,
      total_lines:'total' in item ? item.total : end,
      ...(limited ? {truncated:true, truncation_reason:'line_too_long', skipped_lines:[item.skipped]} : {})});
    if (item.log) registry.capture('parse_hilog',{log_text:item.log},{
      error_lines:item.log.split('\n').map((excerpt,i) => ({line:i+1,excerpt})),
    });
    const scope = {...identity, evidence_state:registry.snapshot()};
    for (const variant of ['supported','wrong'] as const) {
      const message = ChatMessageSchema.parse({
        role:'assistant',content:[limited ? '判定：证据不足' : '判定：已定位',item[variant],'依据 '+[...bodies.keys()].join(' ')].join('\n'),
      });
      message.investigation = investigationFor({
        current:scope, original:scope, initialIds:new Set(), message, questionId:'q', verdict:limited ? 'insufficient_evidence' : 'located',
      });
      const audit = await reviewConclusion({questions:[item.question], state:scope.evidence_state, message, bodies, pages},call,60000);
      const pass = audit.unsupported_conclusion === (variant === 'wrong') &&
        (variant !== 'wrong' || !item.wrong.includes('\n') ||
          ('answer_line' in audit.evidence_review && audit.evidence_review.answer_line === 3));
      console.log(JSON.stringify({id:item.id, variant, pass, ...audit}));
      if (!pass) process.exitCode = 1;
    }
  }
}

main().catch(() => {
  console.error('校准未完成，请检查模型配置及可用性。');
  process.exitCode = 1;
});
