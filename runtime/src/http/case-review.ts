import { join } from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import type { Hono } from 'hono';
import { z } from 'zod';
import type { AuthVariables } from '../auth/index.js';
import { isFaultFinalAnswer } from '../channels/yach/archive.js';
import { archiveId, readArchive, reviewCase, reviewFields, ReviewConflict, ReviewInvalid } from '../evaluation/case-review.js';
import { legacyReads, observedIds } from '../evaluation/reviewed-turn.js';
import { ProductNotFoundError, type ProductStore } from '../product/store.js';

const input = reviewFields.extend({
  revision: z.string().regex(/^[a-f0-9]{64}$/),
  root_cause: reviewFields.shape.root_cause.max(2000),
  evidence_ids: reviewFields.shape.evidence_ids.max(500),
}).strict();

export function registerCaseReview(routes: Hono<{ Variables: AuthVariables }>, store: ProductStore, dir?: string) {
  routes.on(['GET', 'PUT'], '/conversations/:id/messages/:messageId/case-review', async context => {
    context.header('Cache-Control', 'no-store');
    const identity = context.get('identity');
    if (!identity?.subject) return context.json({ detail: '请先登录' }, 403);
    if (!dir) return context.json({ detail: '未配置案例归档目录' }, 503);
    const { id, messageId } = context.req.param();
    if (!archiveId.safeParse(id).success || !archiveId.safeParse(messageId).success) {
      return context.json({ detail: '案例标识无效' }, 400);
    }
    try {
      const conversation = await store.getConversation(id);
      const message = conversation.messages.find(m => m.id === messageId);
      if (!message) return context.json({ detail: '回答不存在' }, 404);
      if (conversation.eval_bug_id || message.role !== 'assistant' || message.status !== 'completed'
          || message.tool_usage.parent_message_id || !isFaultFinalAnswer(message.content, message.response_context?.intent)
          || (message.investigation && message.investigation.validation !== 'accepted')) {
        return context.json({ detail: '仅可复核已完成的故障调查终稿' }, 422);
      }
      const key = id + '-' + messageId;
      const path = join(dir, key + '.json');
      const { value, revision } = await readArchive(path);
      const question = conversation.messages.slice(0, conversation.messages.indexOf(message)).reverse()
        .find(m => m.role === 'user' && (!message.investigation || m.id === message.investigation.question_id));
      // Older archives predate these nullable usage fields. ProductStore supplies
      // null on read. Keep every explicit value and compare the rest verbatim.
      const { analysis_feedback: _archivedFeedback, ...archivedMessage } = {
        context_tokens: null, context_cache_read_tokens: null, ...value.message,
      };
      const { analysis_feedback: _currentFeedback, ...currentMessage } = message;
      if (value.id !== key || value.message_id !== messageId || value.conversation_id !== id
        || value.message.id !== messageId || value.message.status !== 'completed' || value.message.role !== 'assistant'
        || !question?.content || value.input !== question.content
        || !isDeepStrictEqual(archivedMessage, currentMessage)) {
        throw new ReviewConflict('归档与当前问答不一致，不能复核');
      }
      if (context.req.method === 'GET') {
        const review = value.review == null ? null : reviewFields.parse(value.review);
        const legacy = legacyReads(value);
        return context.json({ revision, review, eligible_ids: [...observedIds(value)], ...(legacy.length ? { legacy } : {}) });
      }
      const parsed = input.safeParse(await context.req.json().catch(() => null));
      if (!parsed.success) return context.json({ detail: '请核对复核结论、证据和案例版本' }, 422);
      const data = parsed.data;
      if (data.revision !== revision) throw new ReviewConflict('案例已更新，请重新打开核对');
      await reviewCase(path, {
        revision, outcome: data.outcome, reviewer: identity.subject,
        rootCause: data.root_cause, evidenceIds: data.evidence_ids, diagnosis: data.diagnosis,
      });
      return context.json({ ok: true });
    } catch (error) {
      if (error instanceof ReviewConflict) return context.json({ detail: error.message }, 409);
      if (error instanceof ReviewInvalid) return context.json({ detail: error.message }, 422);
      if (error instanceof ProductNotFoundError || (error as NodeJS.ErrnoException).code === 'ENOENT') {
        return context.json({ detail: '没有找到对应的会话或归档' }, 404);
      }
      return context.json({ detail: '无法核对或保存案例归档，请稍后重试' }, 503);
    }
  });
}
