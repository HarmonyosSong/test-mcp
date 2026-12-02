import assert from 'node:assert/strict';
import test from 'node:test';
import { hasActiveAssistantStream, hasPendingFollowup } from '../src/lib/followup.ts';

test('hasActiveAssistantStream：仅 assistant+streaming 为真', () => {
  assert.equal(hasActiveAssistantStream({ messages: [] }), false);
  assert.equal(
    hasActiveAssistantStream({
      messages: [{ role: 'user', status: 'completed' }],
    }),
    false,
  );
  assert.equal(
    hasActiveAssistantStream({
      messages: [
        { role: 'user', status: 'completed' },
        { role: 'assistant', status: 'streaming' },
      ],
    }),
    true,
  );
  assert.equal(
    hasActiveAssistantStream({
      messages: [{ role: 'assistant', status: 'completed' }],
    }),
    false,
  );
});

test('hasPendingFollowup：sent 协查为真', () => {
  assert.equal(hasPendingFollowup({ consultations: [] }), false);
  assert.equal(
    hasPendingFollowup({ consultations: [{ status: 'sent' }] }),
    true,
  );
  assert.equal(
    hasPendingFollowup({ consultations: [{ status: 'completed' }] }),
    false,
  );
});
