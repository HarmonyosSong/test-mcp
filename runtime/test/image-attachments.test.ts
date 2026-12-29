import assert from 'node:assert/strict';
import { mkdtemp, rm, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import test from 'node:test';

import { createClient } from '@libsql/client';
import { Hono } from 'hono';
import { Mastra } from '@mastra/core/mastra';
import { MastraLanguageModelV2Mock } from '@mastra/core/test-utils/llm-mock';

import {
  ImageAttachmentError,
  ImageAttachmentStore,
  MAX_IMAGE_BYTES,
  inspectImageBytes,
  ownerKeyForSubject,
  type ImageCosClient,
} from '../src/capabilities/image-attachment-store.js';
import {
  ImageInputProcessor,
  collectConversationImageIds,
  createReadUploadedImageTool,
  modelContentWithImages,
} from '../src/diagnosis/image-input.js';
import {
  createMatchPageCandidatesTool,
  defaultPageCandidateIndex,
  selectPageCandidates,
} from '../src/diagnosis/turn/page-candidates.js';
import { ChatMessageSchema, SendMessageRequestSchema, type ChatAttachment, type ChatMessage } from '../src/domain/schemas.js';
import { createConversationRoutes } from '../src/http/conversations.js';
import { ProductStore } from '../src/product/store.js';
import type { AuthVariables } from '../src/auth/index.js';
import type { DiagnosisAgent } from '../src/diagnosis/agent.js';
import type { CapabilityMcp } from '../src/capabilities/mcp.js';
import type { ModelConfiguration } from '../src/model/configuration.js';
import { ModelConfiguration as RealModelConfiguration } from '../src/model/configuration.js';
import { SkillRegistry } from '../src/diagnosis/skills.js';
import { DiagnosisAgent as RealDiagnosisAgent } from '../src/diagnosis/agent.js';

function pngChunk(type: string, data: Buffer): Buffer {
  const header = Buffer.alloc(4);
  header.writeUInt32BE(data.length);
  const crc = Buffer.alloc(4);
  return Buffer.concat([header, Buffer.from(type, 'ascii'), data, crc]);
}

function makePng(width = 4, height = 3, extra: Array<[string, Buffer]> = []): Buffer {
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8;
  ihdr[9] = 2;
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    pngChunk('IHDR', ihdr),
    ...extra.map(([type, data]) => pngChunk(type, data)),
    pngChunk('IDAT', Buffer.from([0x78, 0x9c, 0x03, 0x00, 0x00, 0x00, 0x00, 0x01])),
    pngChunk('IEND', Buffer.alloc(0)),
  ]);
}

function makeJpeg(width = 8, height = 6): Buffer {
  const sof = Buffer.alloc(19);
  sof[0] = 0xff;
  sof[1] = 0xc0;
  sof.writeUInt16BE(17, 2);
  sof[4] = 8;
  sof.writeUInt16BE(height, 5);
  sof.writeUInt16BE(width, 7);
  return Buffer.concat([Buffer.from([0xff, 0xd8]), sof, Buffer.from([0xff, 0xd9])]);
}

function makeWebpVp8x(width = 10, height = 12, flags = 0): Buffer {
  const payload = Buffer.alloc(10);
  payload[0] = flags;
  payload.writeUIntLE(width - 1, 4, 3);
  payload.writeUIntLE(height - 1, 7, 3);
  const chunkHeader = Buffer.alloc(8);
  chunkHeader.write('VP8X', 0, 'ascii');
  chunkHeader.writeUInt32LE(10, 4);
  const body = Buffer.concat([Buffer.from('WEBP'), chunkHeader, payload]);
  const riff = Buffer.alloc(8);
  riff.write('RIFF', 0, 'ascii');
  riff.writeUInt32LE(body.length, 4);
  return Buffer.concat([riff, body]);
}

function fakeCosClient() {
  const objects = new Map<string, Buffer>();
  const client: ImageCosClient = {
    putObject: async (params) => {
      objects.set(String(params.Key), Buffer.from(params.Body as Buffer));
      return {};
    },
    getObject: async (params) => {
      const found = objects.get(String(params.Key));
      if (!found) throw new Error('NoSuchKey');
      return { Body: found };
    },
    getObjectUrl: (params, callback) => {
      callback(null, `https://example.cos.ap-beijing.myqcloud.com/${params.Key}?q-signature=fake-${params.Expires}`);
    },
  };
  return { client, objects };
}

async function makeStore(t: test.TestContext) {
  const dir = await mkdtemp(join(tmpdir(), 'image-attachments-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const cos = fakeCosClient();
  const store = new ImageAttachmentStore({
    config: {
      cosSecretId: 'sid',
      cosSecretKey: 'skey',
      cosRegion: 'ap-beijing',
      cosBucket: 'test-bucket-1250000000',
      cosPrefix: 'troubleshoot-odyssey/test',
      cosSignedUrlTtlSeconds: 900,
      dataRoot: dir,
    },
    client: cos.client,
  });
  return { store, cos, dir };
}

test('图片容器校验：PNG/JPEG/WebP 正常解析，动图与超限拒绝', async () => {
  assert.deepEqual(inspectImageBytes(makePng(120, 80)), { mediaType: 'image/png', width: 120, height: 80 });
  assert.deepEqual(inspectImageBytes(makeJpeg(640, 480)), { mediaType: 'image/jpeg', width: 640, height: 480 });
  assert.deepEqual(inspectImageBytes(makeWebpVp8x(50, 60)), { mediaType: 'image/webp', width: 50, height: 60 });

  assert.throws(() => inspectImageBytes(makePng(10, 10, [['acTL', Buffer.alloc(8)]])), (error: unknown) => {
    assert.ok(error instanceof ImageAttachmentError);
    assert.equal(error.status, 415);
    return true;
  });
  assert.throws(() => inspectImageBytes(makeWebpVp8x(50, 60, 0x02)), /动图/);
  assert.throws(() => inspectImageBytes(makePng(9000, 10)), /单边长度/);
  assert.throws(() => inspectImageBytes(makePng(8000, 5000)), /总像素/);
  assert.throws(() => inspectImageBytes(Buffer.from('not an image at all')), (error: unknown) => {
    assert.ok(error instanceof ImageAttachmentError);
    assert.equal(error.status, 415);
    return true;
  });
  assert.throws(() => inspectImageBytes(Buffer.alloc(MAX_IMAGE_BYTES + 1, 0x89)), (error: unknown) => {
    assert.ok(error instanceof ImageAttachmentError);
    assert.equal(error.status, 413);
    return true;
  });
});

test('ImageAttachmentStore：COS key 与后缀按真实格式，owner 隔离与权限位', async (t) => {
  const { store, cos, dir } = await makeStore(t);
  const jpeg = makeJpeg(32, 16);
  const stored = await store.put('alice', '截图%20一.png', jpeg, 'image/jpeg');
  assert.equal(stored.meta.media_type, 'image/jpeg');
  assert.equal(stored.meta.filename, '截图 一.jpg');
  assert.equal(stored.meta.width, 32);
  assert.equal(stored.meta.url, `/api/attachments/${stored.meta.id}`);
  assert.ok(stored.key.startsWith('troubleshoot-odyssey/test/images/alice/'));
  assert.ok(stored.key.endsWith('.jpg'));
  assert.ok(cos.objects.has(stored.key));

  assert.equal(await store.get('bob', stored.meta.id), null, '跨用户不得读取他人附件元数据');
  assert.equal(await store.get('alice', stored.meta.id)?.then((v) => v?.key), stored.key);
  assert.equal(await store.readBytes('bob', stored.meta.id), null);

  const readBack = await store.readBytes('alice', stored.meta.id);
  assert.ok(readBack?.bytes.equals(jpeg));

  const metaFile = join(dir, 'attachments', 'alice', `${stored.meta.id}.json`);
  assert.equal((await stat(metaFile)).mode & 0o777, 0o600);

  assert.notEqual(ownerKeyForSubject('../../etc/passwd'), '../../etc/passwd');
  const weirdOwner = await store.put('../../etc/passwd', 'a.png', makePng(), 'image/png');
  assert.ok(!weirdOwner.key.includes('..'));

  await assert.rejects(
    store.put('alice', 'a.png', makePng(), 'image/jpeg'),
    (error: unknown) => error instanceof ImageAttachmentError && error.status === 415,
  );
});

test('ImageInputProcessor：只改 prompt 副本、user 标记换预签名 file part、8 张预算与去重', async (t) => {
  const { store } = await makeStore(t);
  const metas: ChatAttachment[] = [];
  for (let i = 0; i < 10; i += 1) {
    const stored = await store.put('alice', `s${i}.png`, makePng(i + 2, 4), 'image/png');
    metas.push(stored.meta);
  }
  const allowedIds = collectConversationImageIds([{ role: 'user', attachments: metas }]);
  const firstFive = metas.slice(0, 5).map((m) => modelContentWithImages('', [m])).join('\n');
  const lastFive = metas.slice(5).map((m) => modelContentWithImages('', [m])).join('\n');
  const prompt = [
    { role: 'system' as const, content: `规则 [用户图片附件 id=${metas[0]!.id}] 不应被替换` },
    { role: 'user' as const, content: [{ type: 'text' as const, text: firstFive }] },
    { role: 'assistant' as const, content: [{ type: 'text' as const, text: `[用户图片附件 id=${metas[9]!.id}] 模型伪造标记` }] },
    { role: 'user' as const, content: [{ type: 'text' as const, text: `${lastFive}\n再看一次 ${modelContentWithImages('', [metas[9]!])}` }] },
  ];
  const snapshot = JSON.parse(JSON.stringify(prompt, (_k, v) => (v instanceof URL ? v.toString() : v)));
  const processor = new ImageInputProcessor({ store, ownerSubject: 'alice', allowedIds, maxImages: 8 });
  const result = await processor.processLLMRequest({ prompt } as never);
  assert.ok(result && 'prompt' in result && result.prompt);
  assert.equal(JSON.stringify(prompt, (_k, v) => (v instanceof URL ? v.toString() : v)), JSON.stringify(snapshot), '不得修改入参 prompt 原对象');

  const next = result.prompt;
  assert.equal(next[0], prompt[0], 'system 消息保持不变');
  assert.equal(next[2], prompt[2], 'assistant 消息保持不变（防模型文本注入触发拉取图片）');

  const fileParts = next.flatMap((m) => m.role === 'user' ? m.content.filter((p) => p.type === 'file') : []);
  assert.equal(fileParts.length, 8, '单次模型请求最多 8 张图');
  for (const part of fileParts) {
    assert.equal(part.type, 'file');
    if (part.type === 'file') {
      assert.ok(part.data instanceof URL);
      assert.ok(part.data.toString().includes('q-signature=fake-900'));
      assert.equal(part.mediaType, 'image/png');
    }
  }

  const allUserText = next.filter((m) => m.role === 'user').flatMap((m) =>
    m.content.filter((p) => p.type === 'text').map((p) => (p.type === 'text' ? p.text : '')),
  ).join('\n');
  assert.ok(allUserText.includes('read_uploaded_image'), '超预算图片转为可重看的文本占位');
  assert.ok(!allUserText.includes('[用户图片附件 id='), '不再残留原始附件标记语法');
});

test('ImageInputProcessor：字节预算与工具标记在连续 tool 块后追加图片 user 消息且不破坏配对', async (t) => {
  const { store } = await makeStore(t);
  const a = await store.put('alice', 'a.png', makePng(2, 2), 'image/png');
  const b = await store.put('alice', 'b.png', makePng(2, 2), 'image/png');
  const allowedIds = new Set([a.meta.id, b.meta.id]);

  const prompt = [
    { role: 'user' as const, content: [{ type: 'text' as const, text: modelContentWithImages('看图', [a.meta, b.meta]) }] },
    { role: 'assistant' as const, content: [{ type: 'tool-call' as const, toolCallId: 'tc1', toolName: 'read_uploaded_image', input: { attachment_id: a.meta.id } }] },
    { role: 'tool' as const, content: [{ type: 'tool-result' as const, toolCallId: 'tc1', toolName: 'read_uploaded_image', output: { type: 'text' as const, value: `[用户图片附件 id=${a.meta.id}]` } }] },
  ];
  const budgetProcessor = new ImageInputProcessor({ store, ownerSubject: 'alice', allowedIds, maxBytes: a.meta.size });
  const budgetResult = await budgetProcessor.processLLMRequest({ prompt } as never);
  assert.ok(budgetResult && 'prompt' in budgetResult && budgetResult.prompt);
  const budgetFiles = budgetResult.prompt.flatMap((m) => m.role === 'user' ? m.content.filter((p) => p.type === 'file') : []);
  assert.equal(budgetFiles.length, 1, '字节预算只放得下 1 张时只发 1 张');

  const processor = new ImageInputProcessor({ store, ownerSubject: 'alice', allowedIds });
  const result = await processor.processLLMRequest({ prompt } as never);
  assert.ok(result && 'prompt' in result && result.prompt);
  const next = result.prompt;
  assert.equal(next[1]!.role, 'assistant');
  assert.equal(next[2]!.role, 'tool', 'assistant tool-call 后紧跟 tool 结果，中间不得插入 user 消息');
  const toolMsg = next[2]!;
  assert.equal(toolMsg.role, 'tool');
  if (toolMsg.role === 'tool') {
    assert.equal(toolMsg.content[0]!.type, 'tool-result');
    assert.ok(!JSON.stringify(toolMsg.content).includes('[用户图片附件 id='));
  }
  assert.equal(next.length, 3, '同一张图已在上方 user 消息展示过时，工具段不重复附同一 file part');

  // 单独工具标记（前文图片已被压缩为占位/无 file 时）会真正附带 file part
  const toolOnlyPrompt = [
    { role: 'assistant' as const, content: [{ type: 'tool-call' as const, toolCallId: 'tc9', toolName: 'read_uploaded_image', input: { attachment_id: b.meta.id } }] },
    { role: 'tool' as const, content: [{ type: 'tool-result' as const, toolCallId: 'tc9', toolName: 'read_uploaded_image', output: { type: 'text' as const, value: `[用户图片附件 id=${b.meta.id}]` } }] },
  ];
  const toolOnlyResult = await processor.processLLMRequest({ prompt: toolOnlyPrompt } as never);
  assert.ok(toolOnlyResult && 'prompt' in toolOnlyResult && toolOnlyResult.prompt);
  const lastMsg = toolOnlyResult.prompt.at(-1)!;
  assert.equal(lastMsg.role, 'user');
  if (lastMsg.role === 'user') {
    assert.equal(lastMsg.content.filter((p) => p.type === 'file').length, 1);
  }
});

test('read_uploaded_image：只允许当前会话图片，跨会话拒绝', async (t) => {
  const { store } = await makeStore(t);
  const mine = await store.put('alice', 'mine.png', makePng(), 'image/png');
  const other = await store.put('bob', 'other.png', makePng(), 'image/png');
  const tool = createReadUploadedImageTool({ store, ownerSubject: 'alice', allowedIds: new Set([mine.meta.id]) });
  const execute = tool.execute as unknown as (input: { attachment_id: string }) => Promise<unknown>;

  const ok = await execute({ attachment_id: mine.meta.id });
  assert.equal(ok, `[用户图片附件 id=${mine.meta.id}]`);

  const denied = await execute({ attachment_id: other.meta.id }) as { isError?: boolean };
  assert.equal(denied.isError, true);

  const missing = await execute({ attachment_id: '00000000-0000-4000-8000-000000000000' }) as { isError?: boolean };
  assert.equal(missing.isError, true);
});

test('match_page_candidates：界面线索命中跨报成功记录页，通用按钮不误报，返回无教学小作文', async () => {
  const index = await defaultPageCandidateIndex();
  assert.ok(index.length > 100, `默认路由表索引页数应充足，实际 ${index.length}`);

  const hits = selectPageCandidates(index, {
    title: '跨报成功记录',
    buttons: ['去结算', '重新跨报'],
    platform: 'harmony',
  });
  assert.ok(hits.length > 0);
  assert.equal(hits[0]!.name, 'CrossReportSucceedListPage');
  assert.equal(hits[0]!.platform, 'harmony');
  assert.ok(hits[0]!.route?.includes('CrossReportSucceedListPage'));
  assert.ok(hits[0]!.matched_clues.length > 0);

  const genericOnly = selectPageCandidates(index, { buttons: ['确定', '取消', '返回'] });
  assert.equal(genericOnly.length, 0, '纯通用按钮不产生误匹配');

  const tool = createMatchPageCandidatesTool();
  const execute = tool.execute as unknown as (input: Record<string, unknown>, ctx: unknown) => Promise<Record<string, unknown>>;
  const result = await execute({ query: '跨报', buttons: ['去结算'] }, {});
  assert.equal('note' in result, false);
  assert.equal('hint' in result, false);
  assert.ok(Array.isArray(result.candidates));
});

test('HTTP 附件接口：config、上传、鉴权预览、跨用户 404 与消息 attachment_ids 绑定', async (t) => {
  const { store, dir } = await makeStore(t);
  const dbStore = new ProductStore(createClient({ url: `file:${join(dir, 'runtime.db')}` }));
  t.after(() => dbStore.close());

  const routes = createConversationRoutes(
    dbStore,
    {
      async *stream(input: { conversation: { messages: ChatMessage[] } }) {
        const userMsg = input.conversation.messages.find((m) => m.role === 'user' && m.attachments?.length);
        assert.ok(userMsg, '模型输入会话中应带有解析后的附件元数据');
        assert.equal(userMsg!.attachments![0]!.id, uploadedId);
        yield { type: 'completed', text: '判定：信息查询\n这是测试截图。', report: null, evidence_state: {}, messages_state: [{ role: 'user', content: `[用户图片附件 id=${uploadedId}]` }], tool_usage: {} };
      },
    } as unknown as DiagnosisAgent,
    {} as unknown as CapabilityMcp,
    { enabled: true, redact: (s: string) => s } as ModelConfiguration,
    { config: undefined, imageAttachmentStore: store, caseArchiveDir: join(dir, 'cases') },
  );

  const app = new Hono<{ Variables: AuthVariables }>();
  app.use('/api/*', async (context, next) => {
    context.set('identity', {
      subject: context.req.header('x-user') ?? 'alice',
      displayName: '测试用户',
      issuer: 'test',
    });
    return next();
  });
  app.route('/api', routes);

  let uploadedId = '';
  const cfgRes = await app.request('/api/attachments/config');
  assert.equal(cfgRes.status, 200);
  assert.deepEqual(await cfgRes.json(), {
    enabled: true,
    mediaTypes: ['image/png', 'image/jpeg', 'image/webp'],
    maxFiles: 4,
    maxFileBytes: MAX_IMAGE_BYTES,
    video: {
      enabled: true,
      mediaTypes: ['video/mp4', 'video/quicktime', 'video/webm'],
      maxBytes: 200 * 1024 * 1024,
      maxFrames: 12,
    },
  });

  const png = makePng(20, 10);
  const uploadRes = await app.request('/api/attachments', {
    method: 'POST',
    headers: { 'content-type': 'image/png', 'x-filename': encodeURIComponent('跨报截图.png'), 'x-user': 'alice' },
    body: new Uint8Array(png),
  });
  assert.equal(uploadRes.status, 201);
  const uploaded = await uploadRes.json() as ChatAttachment;
  uploadedId = uploaded.id;
  assert.equal(uploaded.filename, '跨报截图.png');

  const previewOwn = await app.request(`/api/attachments/${uploadedId}`, { headers: { 'x-user': 'alice' } });
  assert.equal(previewOwn.status, 200);
  assert.equal(previewOwn.headers.get('content-type'), 'image/png');
  assert.equal(previewOwn.headers.get('x-content-type-options'), 'nosniff');
  assert.deepEqual(Buffer.from(await previewOwn.arrayBuffer()), png);

  const previewOther = await app.request(`/api/attachments/${uploadedId}`, { headers: { 'x-user': 'bob' } });
  assert.equal(previewOther.status, 404);

  const badType = await app.request('/api/attachments', {
    method: 'POST',
    headers: { 'content-type': 'image/jpeg', 'x-user': 'alice' },
    body: new Uint8Array(png),
  });
  assert.equal(badType.status, 415);

  const convRes = await app.request('/api/conversations', {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-user': 'alice' },
    body: JSON.stringify({ title: '新会话' }),
  });
  assert.equal(convRes.status, 201);
  const conversation = await convRes.json() as { id: string };

  const crossOwnerSend = await app.request(`/api/conversations/${conversation.id}/messages`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-user': 'bob' },
    body: JSON.stringify({ content: '', attachment_ids: [uploadedId] }),
  });
  assert.equal(crossOwnerSend.status, 404);

  const sendRes = await app.request(`/api/conversations/${conversation.id}/messages`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-user': 'alice' },
    body: JSON.stringify({ content: '', attachment_ids: [uploadedId] }),
  });
  assert.equal(sendRes.status, 200);
  const sseText = await sendRes.text();
  assert.match(sseText, /RUN_FINISHED/);

  const detailRes = await app.request(`/api/conversations/${conversation.id}`, { headers: { 'x-user': 'alice' } });
  assert.equal(detailRes.status, 200);
  const detail = await detailRes.json() as { title: string; messages: ChatMessage[] };
  assert.equal(detail.title, '图片分析');
  const savedUser = detail.messages.find((m) => m.role === 'user')!;
  assert.equal(savedUser.attachments?.[0]?.id, uploadedId);
  assert.equal(savedUser.content, '');

  assert.equal(SendMessageRequestSchema.safeParse({ content: '', attachment_ids: [] }).success, false);
  assert.equal(SendMessageRequestSchema.safeParse({ content: '', attachment_ids: [uploadedId] }).success, true);
});

test('完整 DiagnosisAgent：Mastra processLLMRequest 把图片发给模型，messages_state 只留纯文本标记', async (t) => {
  const { store } = await makeStore(t);
  const stored = await store.put('alice', 'shot.png', makePng(30, 20), 'image/png');
  const userMsg: ChatMessage = ChatMessageSchema.parse({
    id: 'msg-img-1',
    role: 'user',
    content: '',
    attachments: [stored.meta],
    status: 'completed',
  });

  const prompts: Array<Array<{ role: string; content: unknown }>> = [];
  let step = 0;
  const mock = new MastraLanguageModelV2Mock({
    doStream: async (call) => {
      prompts.push(call.prompt as Array<{ role: string; content: unknown }>);
      step += 1;
      const chunks: any[] = [{ type: 'stream-start', warnings: [] }];
      if (step === 1) {
        chunks.push({
          type: 'tool-call',
          toolCallId: 'call-read-img-1',
          toolName: 'read_uploaded_image',
          input: JSON.stringify({ attachment_id: stored.meta.id }),
        });
      } else {
        const text = '判定：信息查询\n截图对应测试页面。\n```diagnosis-meta\n{"consultation_requested":false,"server_claim":false,"evidence_ids":[],"claims":[]}\n```';
        chunks.push(
          { type: 'text-start', id: 't1' },
          { type: 'text-delta', id: 't1', delta: text },
          { type: 'text-end', id: 't1' },
        );
      }
      chunks.push({
        type: 'finish',
        finishReason: step === 1 ? 'tool-calls' : 'stop',
        usage: { inputTokens: 120, outputTokens: 10, totalTokens: 130 },
      });
      return {
        stream: new ReadableStream({
          start(controller) {
            for (const chunk of chunks) controller.enqueue(chunk);
            controller.close();
          },
        }),
      };
    },
  });

  const projectRoot = resolve(dirname(fileURLToPath(import.meta.url)), '../..');
  const skills = new SkillRegistry(resolve(projectRoot, 'skills'));
  await skills.load();
  const modelConfiguration = new RealModelConfiguration({ filePath: join((store as never as { options: { config: { dataRoot: string } } }).options.config.dataRoot, 'model.json'), env: {} });
  Object.defineProperty(modelConfiguration, 'languageModel', { value: async () => mock });

  const agent = new RealDiagnosisAgent(modelConfiguration, skills, new Mastra({ logger: false }));
  const events = [];
  for await (const event of agent.stream({
    conversation: {
      id: 'conv-image-test',
      owner_subject: 'alice',
      messages: [userMsg],
      evidence_state: {},
    },
    content: '',
    imageAttachmentStore: store,
  })) {
    events.push(event);
  }

  assert.equal(step, 2, '应执行一次 read_uploaded_image 工具后再收尾');
  const completed = events.find((e) => e.type === 'completed');
  assert.ok(completed && completed.type === 'completed');

  const countImageFiles = (p: Array<{ role: string; content: unknown }>) => p.reduce((acc, m) => {
    if (!Array.isArray(m.content)) return acc;
    return acc + (m.content as Array<{ type?: string }>).filter((part) => part.type === 'file').length;
  }, 0);
  assert.ok(countImageFiles(prompts[0]!) >= 1, '首轮模型请求即包含图片 file part');
  assert.ok(countImageFiles(prompts[1]!) >= 1, 'read_uploaded_image 后请求也包含图片 file part');

  const stateJson = JSON.stringify(completed.messages_state);
  assert.ok(stateJson.includes(`[用户图片附件 id=${stored.meta.id}]`), 'messages_state 保留纯文本图片标记');
  assert.ok(!stateJson.includes('q-signature'), 'messages_state 不得含 COS 签名参数');
  assert.ok(!stateJson.includes('myqcloud.com'), 'messages_state 不得含预签名 URL');
  assert.ok(!stateJson.includes('data:image'), 'messages_state 不得含 base64 data URL');
});

test('视频关键帧：X-Video-Frame 元数据校验、单视频绑定规则与带时间戳序列标记', async (t) => {
  const { store, dir } = await makeStore(t);
  const dbStore = new ProductStore(createClient({ url: `file:${join(dir, 'runtime.db')}` }));
  t.after(() => dbStore.close());
  const routes = createConversationRoutes(
    dbStore,
    undefined,
    undefined,
    { enabled: true, redact: (s: string) => s } as ModelConfiguration,
    { imageAttachmentStore: store },
  );
  const groupId = 'vid-group-001';
  const uploadFrame = (timestampMs: number, index: number, total = 3, override: Record<string, unknown> = {}) => routes.request('/attachments', {
    method: 'POST',
    headers: {
      'content-type': 'image/jpeg',
      'x-filename': encodeURIComponent(`clip_${index}.jpg`),
      'x-video-frame': encodeURIComponent(JSON.stringify({
        group_id: groupId,
        filename: '录屏问题复现.mp4',
        duration_ms: 5600,
        timestamp_ms: timestampMs,
        index,
        total,
        ...override,
      })),
    },
    body: new Uint8Array(makeJpeg(64, 128)),
  });

  const f0 = await (await uploadFrame(0, 0)).json() as ChatAttachment;
  const f1 = await (await uploadFrame(2400, 1)).json() as ChatAttachment;
  const f2 = await (await uploadFrame(5480, 2)).json() as ChatAttachment;
  assert.equal(f2.kind, 'video_frame');
  assert.equal(f2.video?.filename, '录屏问题复现.mp4');
  assert.equal(f2.video?.timestamp_ms, 5480);

  const badHeader = await routes.request('/attachments', {
    method: 'POST',
    headers: { 'content-type': 'image/jpeg', 'x-video-frame': '%E4%B8%8D%E6%98%AFjson' },
    body: new Uint8Array(makeJpeg(64, 128)),
  });
  assert.equal(badHeader.status, 400);

  const outOfRange = await uploadFrame(9999, 0, 1, { duration_ms: 1000 });
  assert.equal(outOfRange.status, 422);

  const badIndex = await uploadFrame(0, 3, 3);
  assert.equal(badIndex.status, 422, 'index >= total 拒绝');
  assert.ok(f0.id && f1.id);
});

test('视频消息发送校验：拒绝图片混发与多视频混发，modelContentWithImages 按时间排序输出帧序列', async (t) => {
  const { store, dir } = await makeStore(t);
  const dbStore = new ProductStore(createClient({ url: `file:${join(dir, 'runtime.db')}` }));
  t.after(() => dbStore.close());
  const fakeAgent = {
    async *stream() {
      yield { type: 'completed', text: '判定：信息查询\nok', report: null, evidence_state: {}, messages_state: [], tool_usage: {} };
    },
  } as unknown as DiagnosisAgent;
  const routes = createConversationRoutes(
    dbStore,
    fakeAgent,
    {} as unknown as CapabilityMcp,
    { enabled: true, redact: (s: string) => s } as ModelConfiguration,
    { imageAttachmentStore: store },
  );

  const putFrame = async (groupId: string, ts: number, index: number) => (await store.put('local', `f${index}.jpg`, makeJpeg(32, 64), 'image/jpeg', {
    group_id: groupId, filename: `${groupId}.mp4`, duration_ms: 6000, timestamp_ms: ts, index, total: 2,
  })).meta;
  const v1a = await putFrame('g1', 0, 0);
  const v1b = await putFrame('g1', 5900, 1);
  const v2a = await putFrame('g2', 0, 0);
  const img = (await store.put('local', 'i.png', makePng(), 'image/png')).meta;
  const conv = await dbStore.createConversation({ title: 'v' });

  const send = (ids: string[]) => routes.request(`/conversations/${conv.id}/messages`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ content: '看视频', attachment_ids: ids }),
  });

  assert.equal((await send([v1a.id, img.id])).status, 422, '视频帧与普通图片混发拒绝');
  assert.equal((await send([v1a.id, v2a.id])).status, 422, '两个不同视频混发拒绝');

  // 故意逆序传 attachment_ids，模型侧仍应按时间戳正序排列
  const okRes = await send([v1b.id, v1a.id]);
  assert.equal(okRes.status, 200);
  await okRes.text();
  const saved = await dbStore.getConversation(conv.id);
  const userMsg = saved.messages.find((m) => m.role === 'user')!;
  assert.equal(userMsg.attachments?.length, 2);

  const modelContent = modelContentWithImages('', userMsg.attachments);
  const i1 = modelContent.indexOf('第1帧（0.0s）');
  const i2 = modelContent.indexOf('第2帧（5.9s）');
  assert.ok(i1 >= 0 && i2 > i1, `应按时间正序输出帧标记，实际：${modelContent}`);
  assert.ok(modelContent.indexOf(`[用户图片附件 id=${v1a.id}]`) < modelContent.indexOf(`[用户图片附件 id=${v1b.id}]`));
  assert.ok(modelContent.includes('录屏') || modelContent.includes('g1.mp4'));
});
