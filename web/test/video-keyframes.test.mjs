import assert from 'node:assert/strict';
import test from 'node:test';

import {
  isVideoFile,
  pickKeyFrameTimestamps,
} from '../src/lib/videoKeyframes.ts';

test('isVideoFile 识别 mp4/mov/webm 扩展与 MIME，不误伤图片和 GIF', () => {
  assert.equal(isVideoFile({ name: '录屏.MP4', type: '' }), true);
  assert.equal(isVideoFile({ name: 'clip.MOV', type: 'video/quicktime' }), true);
  assert.equal(isVideoFile({ name: 'a.webm', type: 'video/webm' }), true);
  assert.equal(isVideoFile({ name: 'b.mp4', type: '' }), true);
  assert.equal(isVideoFile({ name: 'a.png', type: 'image/png' }), false);
  assert.equal(isVideoFile({ name: 'a.gif', type: 'image/gif' }), false);
  assert.equal(isVideoFile({ name: 'a.svg', type: 'image/svg+xml' }), false);
});

test('短录屏：首尾帧必保留，末帧落在结尾报错区，画面突变点入选', () => {
  // 模拟 5.6s 视频：0~1.4s 静态列表页，1.6s 变「提交中」，3.2s 弹出报错并持续到结束
  const samples = [];
  for (let i = 0; i < 12; i += 1) {
    const t = Number(((5.4 * i) / 11).toFixed(3));
    const diff = i === 3 ? 14.2 : i === 6 ? 28.6 : i === 4 ? 6.0 : 0.2;
    samples.push({ timeSec: t, diffScore: diff });
  }
  const times = pickKeyFrameTimestamps(samples, 5.6, 12);
  assert.ok(times.length >= 4 && times.length <= 12);
  assert.equal(times[0], 0);
  assert.ok(times.at(-1) >= 5.2, `末帧必须接近结尾（覆盖最后报错弹窗），实际 ${times.at(-1)}`);
  for (let i = 1; i < times.length; i += 1) assert.ok(times[i] > times[i - 1]);
  assert.ok(times.some((t) => Math.abs(t - samples[6].timeSec) < 0.6), `突变报错帧应被优先选中，实际 ${times}`);
});

test('静态长录屏：不抽满无意义重复帧上限，仍覆盖首尾', () => {
  const samples = Array.from({ length: 30 }, (_, i) => ({ timeSec: (60 * i) / 29, diffScore: i === 0 ? 0 : 0.3 }));
  const times = pickKeyFrameTimestamps(samples, 60, 12);
  assert.ok(times.length <= 12);
  assert.equal(times[0], 0);
  assert.ok(times.at(-1) > 58);
});

test('长视频中的瞬时弹窗突变不被均匀采样漏掉，且总数不超过预算', () => {
  const samples = Array.from({ length: 30 }, (_, i) => ({
    timeSec: Number(((300 * i) / 29).toFixed(3)),
    diffScore: 0.1,
  }));
  samples.push({ timeSec: 247.3, diffScore: 46.8 });
  const times = pickKeyFrameTimestamps(samples, 300, 12);
  assert.ok(times.length <= 12);
  assert.equal(times[0], 0);
  assert.ok(times.at(-1) >= 298);
  assert.ok(times.some((t) => Math.abs(t - 247.3) < 0.3), `瞬时突变点 247.3s 应保留，实际 ${times}`);
});

test('极端输入不抛错：极小视频、maxFrames=2', () => {
  assert.deepEqual(pickKeyFrameTimestamps([], 0.05, 12).length >= 1, true);
  const two = pickKeyFrameTimestamps([{ timeSec: 0, diffScore: 0 }], 10, 2);
  assert.equal(two.length, 2);
  assert.equal(two[0], 0);
});
