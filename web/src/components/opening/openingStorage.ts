export const OPENING_STORAGE_KEY = 'harmony-agent:opening-sequence:v1';

export type OpeningMode = 'full' | 'short' | 'reduced';

export interface OpeningStorage {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
}

/** 按本地自然日记录：每天第一次完整播放，后续只保留短版品牌反馈。 */
export function openingDayKey(now: Date): string {
  const year = now.getFullYear();
  const month = String(now.getMonth() + 1).padStart(2, '0');
  const day = String(now.getDate()).padStart(2, '0');
  return `${year}-${month}-${day}`;
}

export function resolveOpeningMode(
  storage: OpeningStorage | null,
  now: Date,
  reducedMotion: boolean,
): OpeningMode {
  if (reducedMotion) return 'reduced';
  try {
    return storage?.getItem(OPENING_STORAGE_KEY) === openingDayKey(now) ? 'short' : 'full';
  } catch {
    return 'full';
  }
}

export function markOpeningSeen(storage: OpeningStorage | null, now: Date): void {
  try {
    storage?.setItem(OPENING_STORAGE_KEY, openingDayKey(now));
  } catch {
    // 隐私模式或禁用存储时，动画仍可正常结束，不阻断主界面。
  }
}
