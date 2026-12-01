import assert from 'node:assert/strict';
import test from 'node:test';
import {
  OPENING_STORAGE_KEY,
  markOpeningSeen,
  openingDayKey,
  resolveOpeningMode,
} from '../src/components/opening/openingStorage.ts';

function memoryStorage(initial = null) {
  const values = new Map(initial ? [[OPENING_STORAGE_KEY, initial]] : []);
  return {
    getItem: (key) => values.get(key) ?? null,
    setItem: (key, value) => values.set(key, value),
    value: () => values.get(OPENING_STORAGE_KEY),
  };
}

const monday = new Date(2026, 10, 30, 17, 20);

test('每天首次进入播放完整版，当天再次进入使用短版', () => {
  const storage = memoryStorage();
  assert.equal(resolveOpeningMode(storage, monday, false), 'full');
  markOpeningSeen(storage, monday);
  assert.equal(storage.value(), '2026-11-30');
  assert.equal(resolveOpeningMode(storage, new Date(2026, 10, 30, 23, 59), false), 'short');
  assert.equal(resolveOpeningMode(storage, new Date(2026, 11, 1, 0, 0), false), 'full');
});

test('减少动态效果优先于存储状态', () => {
  const storage = memoryStorage('2026-11-30');
  assert.equal(resolveOpeningMode(storage, monday, true), 'reduced');
});

test('日期键使用本地年月日并补齐单位数', () => {
  assert.equal(openingDayKey(new Date(2026, 0, 2, 8, 0)), '2026-01-02');
});

test('存储不可用时不阻断启动层', () => {
  const broken = {
    getItem() { throw new Error('denied'); },
    setItem() { throw new Error('denied'); },
  };
  assert.equal(resolveOpeningMode(broken, monday, false), 'full');
  assert.doesNotThrow(() => markOpeningSeen(broken, monday));
  assert.equal(resolveOpeningMode(null, monday, false), 'full');
  assert.doesNotThrow(() => markOpeningSeen(null, monday));
});
