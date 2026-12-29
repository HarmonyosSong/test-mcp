export interface FrameSample {
  timeSec: number;
  /** 与上一候选帧的灰度平均绝对差（0~255），首帧为 0。 */
  diffScore: number;
}

export const DEFAULT_MAX_VIDEO_FRAMES = 12;
export const DEFAULT_MAX_VIDEO_BYTES = 200 * 1024 * 1024;
export const MAX_FRAME_LONG_EDGE = 1280;

const VIDEO_EXTENSIONS = new Set(['.mp4', '.m4v', '.mov', '.webm']);
const VIDEO_MIME_TYPES = new Set(['video/mp4', 'video/x-m4v', 'video/quicktime', 'video/webm']);

export function isVideoFile(file: Pick<File, 'name' | 'type'>): boolean {
  const dot = file.name.lastIndexOf('.');
  const ext = dot >= 0 ? file.name.slice(dot).toLowerCase() : '';
  if (VIDEO_EXTENSIONS.has(ext)) return true;
  return VIDEO_MIME_TYPES.has((file.type || '').toLowerCase());
}

function clamp(value: number, min: number, max: number): number {
  return Math.min(max, Math.max(min, value));
}

/**
 * 从候选帧的像素变化序列里挑最终关键帧时间点（秒，升序）：
 * - 首帧（≈0s）与末帧（接近结尾、避开容器尾部黑帧）永远保留；
 * - 画面突变（如弹窗报错、页面跳转）优先入选；
 * - 剩余名额用「离已选帧最远」的均匀网格点补齐，避免静态片段挤掉变化片段。
 */
export function pickKeyFrameTimestamps(
  samples: readonly FrameSample[],
  durationSec: number,
  maxFrames = DEFAULT_MAX_VIDEO_FRAMES,
): number[] {
  const duration = Number.isFinite(durationSec) && durationSec > 0 ? durationSec : 1;
  const cap = Math.max(2, Math.floor(maxFrames));
  if (duration <= 0.15) return [0];
  if (cap === 2) return [0, Number((duration - Math.min(0.05, duration * 0.03)).toFixed(3))];

  const tailMargin = Math.min(0.2, duration * 0.03);
  const endTime = Math.max(0.05, duration - tailMargin);
  const picked: number[] = [0, Number(endTime.toFixed(3))];

  const minSeparation = Math.min(1.0, Math.max(0.15, (duration / cap) * 0.55));
  const cleanSamples = samples
    .filter((s) => Number.isFinite(s.timeSec) && Number.isFinite(s.diffScore))
    .map((s) => ({ timeSec: clamp(s.timeSec, 0, endTime), diffScore: Math.max(0, s.diffScore) }))
    .sort((a, b) => b.diffScore - a.diffScore);

  const minDistToPicked = (t: number) => Math.min(...picked.map((p) => Math.abs(p - t)));
  const changeQuota = Math.min(cap - 2, Math.max(2, Math.floor(cap / 3)));
  let changeAdded = 0;
  for (const sample of cleanSamples) {
    if (changeAdded >= changeQuota || picked.length >= cap) break;
    if (sample.diffScore < 2.5) break;
    if (sample.timeSec <= 0.05 || sample.timeSec >= endTime - 0.05) continue;
    if (minDistToPicked(sample.timeSec) < minSeparation) continue;
    picked.push(Number(sample.timeSec.toFixed(3)));
    changeAdded += 1;
  }

  const targetTotal = clamp(Math.ceil(duration / 1.5) + 1, 3, cap);
  const gridSize = Math.max(cap * 3, 12);
  const grid = Array.from({ length: gridSize }, (_, i) => (endTime * i) / (gridSize - 1));
  while (picked.length < targetTotal) {
    let best: number | null = null;
    let bestDist = -1;
    for (const t of grid) {
      if (t <= 0.03 || t >= endTime - 0.03) continue;
      const dist = minDistToPicked(t);
      if (dist > bestDist + 1e-9) {
        bestDist = dist;
        best = t;
      }
    }
    if (best === null || bestDist < 0.1) break;
    picked.push(Number(best.toFixed(3)));
  }

  const sorted = [...new Set(picked)].sort((a, b) => a - b);
  const result: number[] = [];
  for (const t of sorted) {
    if (result.length && t - result[result.length - 1]! < 0.1) continue;
    result.push(t);
  }
  while (result.length > cap) result.splice(result.length - 2, 1);
  return result;
}

export interface ExtractedVideoFrame {
  blob: Blob;
  previewUrl: string;
  timestampMs: number;
  width: number;
  height: number;
}

export interface ExtractedVideoKeyframes {
  durationMs: number;
  width: number;
  height: number;
  frames: ExtractedVideoFrame[];
}

function seekVideo(video: HTMLVideoElement, timeSec: number, signal?: AbortSignal): Promise<void> {
  const target = Math.max(0, timeSec);
  if (video.readyState >= 2 && Math.abs(video.currentTime - target) < 0.001) {
    return Promise.resolve();
  }
  return new Promise<void>((resolve, reject) => {
    const cleanup = () => {
      window.clearTimeout(timer);
      video.removeEventListener('seeked', onSeeked);
      video.removeEventListener('error', onError);
      signal?.removeEventListener('abort', onAbort);
    };
    const timer = window.setTimeout(() => {
      cleanup();
      reject(new Error('视频帧定位超时，建议转换为 MP4（H.264）格式后重试'));
    }, 8_000);
    const onSeeked = () => { cleanup(); resolve(); };
    const onError = () => { cleanup(); reject(new Error('视频解码失败，文件可能已损坏或编码不受支持')); };
    const onAbort = () => { cleanup(); reject(new DOMException('已取消', 'AbortError')); };
    if (signal?.aborted) { onAbort(); return; }
    video.addEventListener('seeked', onSeeked);
    video.addEventListener('error', onError);
    signal?.addEventListener('abort', onAbort);
    try {
      video.currentTime = target;
    } catch (error) {
      cleanup();
      reject(error);
    }
  });
}

function toJpegBlob(canvas: HTMLCanvasElement, quality: number): Promise<Blob> {
  return new Promise((resolve, reject) => {
    canvas.toBlob((blob) => {
      if (blob) resolve(blob);
      else reject(new Error('视频帧编码 JPEG 失败'));
    }, 'image/jpeg', quality);
  });
}

/**
 * 浏览器本地解码视频并抽取关键帧：只上传抽出的 JPEG 帧，不上传原始视频字节，也不依赖服务端 ffmpeg。
 */
export async function extractVideoKeyframes(
  file: File,
  options: {
    signal?: AbortSignal;
    maxFrames?: number;
    onProgress?: (text: string) => void;
  } = {},
): Promise<ExtractedVideoKeyframes> {
  const maxFrames = options.maxFrames ?? DEFAULT_MAX_VIDEO_FRAMES;
  const signal = options.signal;
  const sourceUrl = URL.createObjectURL(file);
  const video = document.createElement('video');
  video.muted = true;
  video.playsInline = true;
  video.preload = 'auto';
  video.src = sourceUrl;

  const createdUrls: string[] = [];
  const revokeCreated = () => {
    for (const url of createdUrls) URL.revokeObjectURL(url);
  };

  try {
    options.onProgress?.('正在读取视频信息…');
    await new Promise<void>((resolve, reject) => {
      const timer = window.setTimeout(() => { cleanup(); reject(new Error('读取视频元信息超时，建议转换为 MP4（H.264）格式')); }, 20_000);
      const cleanup = () => {
        window.clearTimeout(timer);
        video.removeEventListener('loadeddata', onLoaded);
        video.removeEventListener('error', onError);
        signal?.removeEventListener('abort', onAbort);
      };
      const onLoaded = () => { cleanup(); resolve(); };
      const onError = () => { cleanup(); reject(new Error('浏览器无法解码该视频，建议转换为 MP4（H.264）格式')); };
      const onAbort = () => { cleanup(); reject(new DOMException('已取消', 'AbortError')); };
      if (signal?.aborted) { onAbort(); return; }
      video.addEventListener('loadeddata', onLoaded);
      video.addEventListener('error', onError);
      signal?.addEventListener('abort', onAbort);
      video.load();
    });

    let durationSec = video.duration;
    if (!Number.isFinite(durationSec) || durationSec <= 0) {
      // MediaRecorder 录制的部分 WebM 未写 duration，先跳到远端触发浏览器计算真实时长。
      await new Promise<void>((resolve) => {
        const timer = window.setTimeout(done, 5_000);
        function done() {
          window.clearTimeout(timer);
          video.removeEventListener('timeupdate', done);
          resolve();
        }
        video.addEventListener('timeupdate', done);
        video.currentTime = 1e6;
      });
      durationSec = Number.isFinite(video.duration) && video.duration > 0 ? video.duration : Math.max(1, video.currentTime);
    }

    const srcW = video.videoWidth || 1280;
    const srcH = video.videoHeight || 720;
    const scale = Math.min(1, MAX_FRAME_LONG_EDGE / Math.max(srcW, srcH));
    const width = Math.max(2, Math.round((srcW * scale) / 2) * 2);
    const height = Math.max(2, Math.round((srcH * scale) / 2) * 2);

    const fullCanvas = document.createElement('canvas');
    fullCanvas.width = width;
    fullCanvas.height = height;
    const fullCtx = fullCanvas.getContext('2d');
    if (!fullCtx) throw new Error('浏览器 Canvas 不可用');

    const thumbCanvas = document.createElement('canvas');
    thumbCanvas.width = 48;
    thumbCanvas.height = 48;
    const thumbCtx = thumbCanvas.getContext('2d', { willReadFrequently: true });
    if (!thumbCtx) throw new Error('浏览器 Canvas 不可用');

    const endTime = Math.max(0.05, durationSec - Math.min(0.2, durationSec * 0.03));
    const candidateCount = clamp(Math.ceil(durationSec * 2), 6, 30);
    const samples: FrameSample[] = [];
    let prevPixels: Uint8ClampedArray | null = null;

    for (let i = 0; i < candidateCount; i += 1) {
      if (signal?.aborted) throw new DOMException('已取消', 'AbortError');
      const t = endTime * (i / (candidateCount - 1));
      await seekVideo(video, t, signal);
      fullCtx.drawImage(video, 0, 0, width, height);
      thumbCtx.drawImage(fullCanvas, 0, 0, 48, 48);
      const data = thumbCtx.getImageData(0, 0, 48, 48).data;
      let diff = 0;
      if (prevPixels) {
        const pixels = data.length / 4;
        for (let p = 0; p < data.length; p += 4) {
          diff += Math.abs(data[p]! - prevPixels[p]!) + Math.abs(data[p + 1]! - prevPixels[p + 1]!) + Math.abs(data[p + 2]! - prevPixels[p + 2]!);
        }
        diff /= pixels * 3;
      }
      samples.push({ timeSec: t, diffScore: diff });
      prevPixels = new Uint8ClampedArray(data);
    }

    const times = pickKeyFrameTimestamps(samples, durationSec, maxFrames);
    const frames: ExtractedVideoFrame[] = [];
    for (const [index, t] of times.entries()) {
      if (signal?.aborted) throw new DOMException('已取消', 'AbortError');
      options.onProgress?.(`正在抽取第 ${index + 1}/${times.length} 帧…`);
      await seekVideo(video, t, signal);
      fullCtx.drawImage(video, 0, 0, width, height);
      const blob = await toJpegBlob(fullCanvas, 0.88);
      const previewUrl = URL.createObjectURL(blob);
      createdUrls.push(previewUrl);
      frames.push({
        blob,
        previewUrl,
        timestampMs: Math.min(Math.round(durationSec * 1000), Math.max(0, Math.round(t * 1000))),
        width,
        height,
      });
    }

    return { durationMs: Math.round(durationSec * 1000), width, height, frames };
  } catch (error) {
    revokeCreated();
    throw error;
  } finally {
    video.removeAttribute('src');
    video.load();
    URL.revokeObjectURL(sourceUrl);
  }
}
