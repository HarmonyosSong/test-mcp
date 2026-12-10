import assert from 'node:assert/strict';
import test from 'node:test';

import type { ContactResolver } from '../src/channels/yach/contacts.js';
import {
  needsOperatorNameResolve,
  resolveEvalOperatorNames,
  resolveOperatorNameForImport,
} from '../src/bug-evaluation/resolve-operator-names.js';
import type { EvalCaseListItem } from '../src/bug-evaluation/types.js';

test('needsOperatorNameResolve treats workcode-as-name as missing', () => {
  assert.equal(needsOperatorNameResolve('347273', null), true);
  assert.equal(needsOperatorNameResolve('347273', '347273'), true);
  assert.equal(needsOperatorNameResolve('347273', '张三'), false);
  assert.equal(needsOperatorNameResolve(null, null), false);
});

test('resolveOperatorNameForImport uses contacts when displayName equals subject', async () => {
  const resolver: ContactResolver = {
    async resolveNames(codes) {
      return new Map(codes.map((code) => [code, `姓名-${code}`]));
    },
  };
  const name = await resolveOperatorNameForImport(
    { subject: '347273', displayName: '347273' },
    resolver,
  );
  assert.equal(name, '姓名-347273');
});

test('resolveEvalOperatorNames backfills and persists', async () => {
  const resolver: ContactResolver = {
    async resolveNames() {
      return new Map([['347273', '李四']]);
    },
  };
  const items = [
    {
      bug_id: 'manual-1',
      imported_by: '347273',
      imported_by_name: '347273',
    },
  ] as EvalCaseListItem[];
  const persisted: Array<{ bugId: string; name: string }> = [];
  await resolveEvalOperatorNames(items, resolver, async (bugId, name) => {
    persisted.push({ bugId, name });
  });
  assert.equal(items[0]?.imported_by_name, '李四');
  assert.deepEqual(persisted, [{ bugId: 'manual-1', name: '李四' }]);
});
