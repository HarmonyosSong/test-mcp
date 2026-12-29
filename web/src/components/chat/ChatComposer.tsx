import { AlertCircle, Film, ImagePlus, LoaderCircle, SendHorizonal, Square, X } from 'lucide-react';
import { type ClipboardEvent, type DragEvent, type ReactNode, useCallback, useEffect, useRef, useState } from 'react';
import { api, uploadAttachmentImage } from '../../api';
import type { AttachmentConfig } from '../../types';
import {
  DEFAULT_MAX_VIDEO_BYTES,
  DEFAULT_MAX_VIDEO_FRAMES,
  extractVideoKeyframes,
  isVideoFile,
} from '../../lib/videoKeyframes';
import { MagneticButton } from '../MagneticButton';

interface ChatComposerProps {
  disabled: boolean;
  sending: boolean;
  value: string;
  onChange: (text: string) => void;
  /** 操作区左侧的附加内容（模型选择器、上下文用量等） */
  toolbarExtra?: ReactNode;
  onSend: (content: string, attachmentIds?: string[]) => void;
  onStop: () => void;
}

type ImageDraft = {
  kind: 'image';
  localId: string;
  file: File;
  previewUrl: string;
  filename: string;
  status: 'uploading' | 'ready' | 'error';
  attachmentId?: string;
  error?: string;
};

type VideoFrameDraft = {
  blob: Blob;
  previewUrl: string;
  timestampMs: number;
  attachmentId?: string;
};

type VideoDraft = {
  kind: 'video';
  localId: string;
  groupId: string;
  file: File;
  filename: string;
  status: 'extracting' | 'uploading' | 'ready' | 'error';
  progressText: string;
  durationMs: number;
  error?: string;
  frames: VideoFrameDraft[];
};

type DraftItem = ImageDraft | VideoDraft;

const DEFAULT_CONFIG: AttachmentConfig = {
  enabled: true,
  mediaTypes: ['image/png', 'image/jpeg', 'image/webp'],
  maxFiles: 4,
  maxFileBytes: 10 * 1024 * 1024,
  video: {
    enabled: true,
    mediaTypes: ['video/mp4', 'video/quicktime', 'video/webm'],
    maxBytes: DEFAULT_MAX_VIDEO_BYTES,
    maxFrames: DEFAULT_MAX_VIDEO_FRAMES,
  },
};

const ACCEPT_STRING = [
  'image/png', 'image/jpeg', 'image/webp', '.png', '.jpg', '.jpeg', '.webp',
  'video/mp4', 'video/quicktime', 'video/webm', '.mp4', '.m4v', '.mov', '.webm',
].join(',');

function makeLocalId(): string {
  return `${Date.now()}-${Math.random().toString(36).slice(2, 10)}`;
}

function formatSec(ms: number): string {
  return `${(ms / 1000).toFixed(1)}s`;
}

export function ChatComposer({
  disabled,
  sending,
  value,
  onChange,
  toolbarExtra,
  onSend,
  onStop,
}: ChatComposerProps) {
  const [config, setConfig] = useState<AttachmentConfig>(DEFAULT_CONFIG);
  const [drafts, setDrafts] = useState<DraftItem[]>([]);
  const [uploadError, setUploadError] = useState('');
  const fileInputRef = useRef<HTMLInputElement | null>(null);
  const previewUrlsRef = useRef<Set<string>>(new Set());
  const controllersRef = useRef<Map<string, AbortController>>(new Map());
  const draftsStateRef = useRef<DraftItem[]>(drafts);
  draftsStateRef.current = drafts;

  useEffect(() => {
    let stale = false;
    api.attachmentConfig()
      .then((cfg) => { if (!stale) setConfig(cfg); })
      .catch(() => { if (!stale) setConfig({ ...DEFAULT_CONFIG, enabled: false, video: { ...DEFAULT_CONFIG.video!, enabled: false } }); });
    const urls = previewUrlsRef.current;
    const controllers = controllersRef.current;
    return () => {
      stale = true;
      for (const ctrl of controllers.values()) ctrl.abort();
      controllers.clear();
      for (const url of urls) URL.revokeObjectURL(url);
      urls.clear();
    };
  }, []);

  const videoEnabled = Boolean(config.enabled && (config.video?.enabled ?? true));

  const patchDraft = useCallback((localId: string, updater: (draft: DraftItem) => DraftItem) => {
    setDrafts((prev) => prev.map((d) => (d.localId === localId ? updater(d) : d)));
  }, []);

  const uploadVideoFrames = useCallback(async (
    localId: string,
    file: File,
    groupId: string,
    durationMs: number,
    frames: VideoFrameDraft[],
    signal: AbortSignal,
  ) => {
    const total = frames.length;
    for (let index = 0; index < total; index += 1) {
      const frame = frames[index]!;
      if (frame.attachmentId) continue;
      setDrafts((prev) => prev.map((d) => d.localId === localId && d.kind === 'video'
        ? { ...d, status: 'uploading', progressText: `正在上传关键帧 ${index + 1}/${total}…` }
        : d));
      const uploaded = await uploadAttachmentImage(
        frame.blob,
        `${file.name.replace(/\.[^.]*$/, '') || 'video'}_frame_${index + 1}.jpg`,
        signal,
        {
          group_id: groupId,
          filename: file.name || 'video.mp4',
          duration_ms: durationMs,
          timestamp_ms: frame.timestampMs,
          index,
          total,
        },
      );
      setDrafts((prev) => prev.map((d) => {
        if (d.localId !== localId || d.kind !== 'video') return d;
        const nextFrames = d.frames.map((f, idx) => (idx === index ? { ...f, attachmentId: uploaded.id } : f));
        return { ...d, frames: nextFrames };
      }));
    }
  }, []);

  const runVideoPipeline = useCallback(async (localId: string, file: File, groupId: string, reuseExtracted: boolean) => {
    controllersRef.current.get(localId)?.abort();
    const controller = new AbortController();
    controllersRef.current.set(localId, controller);
    const videoMaxFrames = config.video?.maxFrames ?? DEFAULT_MAX_VIDEO_FRAMES;

    try {
      let durationMs = 0;
      let framesToUpload: VideoFrameDraft[] = [];
      const found = draftsStateRef.current.find((d) => d.localId === localId);
      const current = found && found.kind === 'video'
        ? { durationMs: found.durationMs, frames: found.frames }
        : { durationMs: 0, frames: [] };
      if (reuseExtracted && current.frames.length > 0) {
        durationMs = current.durationMs;
        framesToUpload = current.frames;
      } else {
        patchDraft(localId, (d) => (d.kind === 'video' ? { ...d, status: 'extracting', error: undefined, progressText: '准备抽帧…' } : d));
        const extracted = await extractVideoKeyframes(file, {
          signal: controller.signal,
          maxFrames: videoMaxFrames,
          onProgress: (text) => patchDraft(localId, (d) => (d.kind === 'video' ? { ...d, progressText: text } : d)),
        });
        durationMs = extracted.durationMs;
        framesToUpload = extracted.frames.map((f) => ({ blob: f.blob, previewUrl: f.previewUrl, timestampMs: f.timestampMs }));
        patchDraft(localId, (d) => (d.kind === 'video' ? { ...d, durationMs, frames: framesToUpload } : d));
      }

      await uploadVideoFrames(localId, file, groupId, durationMs, framesToUpload, controller.signal);
      patchDraft(localId, (d) => (d.kind === 'video' ? { ...d, status: 'ready', error: undefined, progressText: '' } : d));
    } catch (error) {
      if (controller.signal.aborted) return;
      const message = error instanceof Error ? error.message : '视频处理失败';
      patchDraft(localId, (d) => (d.kind === 'video' ? { ...d, status: 'error', error: message, progressText: '' } : d));
    } finally {
      if (controllersRef.current.get(localId) === controller) controllersRef.current.delete(localId);
    }
  }, [config.video?.maxFrames, patchDraft, uploadVideoFrames]);

  const startImageUpload = useCallback((localId: string, file: File) => {
    uploadAttachmentImage(file, file.name || 'image.png')
      .then((att) => {
        patchDraft(localId, (d) => (d.kind === 'image' ? { ...d, status: 'ready', attachmentId: att.id, error: undefined } : d));
      })
      .catch((error) => {
        const message = error instanceof Error ? error.message : '图片上传失败';
        patchDraft(localId, (d) => (d.kind === 'image' ? { ...d, status: 'error', error: message } : d));
      });
  }, [patchDraft]);

  const addFiles = useCallback((incoming: File[]) => {
    if (!config.enabled || disabled || sending || !incoming.length) return;
    const videos = incoming.filter(isVideoFile);
    const images = incoming.filter((file) => !isVideoFile(file));

    if (videos.length) {
      if (!videoEnabled) {
        setUploadError('当前服务未开启视频附件能力');
        return;
      }
      if (videos.length > 1) {
        setUploadError('一次请只发送 1 个视频，多个录屏请分轮发送');
        return;
      }
      if (drafts.length > 0 || images.length > 0) {
        setUploadError('视频请单独作为一条消息发送（请先移除当前草稿，或下一轮再发视频）');
        return;
      }
      const videoFile = videos[0]!;
      const maxVideoBytes = config.video?.maxBytes ?? DEFAULT_MAX_VIDEO_BYTES;
      if (videoFile.size > maxVideoBytes) {
        setUploadError(`视频文件超过 ${Math.round(maxVideoBytes / 1024 / 1024)}MB 上限`);
        return;
      }
      setUploadError('');
      const localId = makeLocalId();
      const groupId = (crypto.randomUUID?.() ?? makeLocalId()).replace(/-/g, '');
      setDrafts([{
        kind: 'video',
        localId,
        groupId,
        file: videoFile,
        filename: videoFile.name || 'video.mp4',
        status: 'extracting',
        progressText: '正在准备抽取关键帧…',
        durationMs: 0,
        frames: [],
      }]);
      void runVideoPipeline(localId, videoFile, groupId, false);
      return;
    }

    const allowedTypes = new Set(config.mediaTypes);
    const valid: File[] = [];
    const rejectedReasons: string[] = [];
    for (const file of images) {
      if (file.type && !allowedTypes.has(file.type)) {
        rejectedReasons.push(`${file.name || '图片'}：仅支持 PNG/JPEG/WebP 静态图片`);
      } else if (file.size > config.maxFileBytes) {
        rejectedReasons.push(`${file.name || '图片'}：超过 ${Math.round(config.maxFileBytes / 1024 / 1024)}MB 上限`);
      } else {
        valid.push(file);
      }
    }
    const room = Math.max(0, config.maxFiles - drafts.length);
    const accepted = valid.slice(0, room);
    if (valid.length > room) rejectedReasons.push(`每条消息最多 ${config.maxFiles} 张图片`);
    setUploadError(rejectedReasons.join('；'));
    if (!accepted.length) return;

    const nextDrafts: ImageDraft[] = accepted.map((file) => {
      const previewUrl = URL.createObjectURL(file);
      previewUrlsRef.current.add(previewUrl);
      return {
        kind: 'image',
        localId: makeLocalId(),
        file,
        previewUrl,
        filename: file.name || '截图.png',
        status: 'uploading',
      };
    });
    setDrafts((prev) => [...prev, ...nextDrafts].slice(0, config.maxFiles));
    for (const draft of nextDrafts) startImageUpload(draft.localId, draft.file);
  }, [config, disabled, drafts.length, runVideoPipeline, sending, startImageUpload, videoEnabled]);

  const removeDraft = (localId: string) => {
    controllersRef.current.get(localId)?.abort();
    controllersRef.current.delete(localId);
    setDrafts((prev) => {
      const target = prev.find((d) => d.localId === localId);
      if (target) {
        const urls = target.kind === 'video' ? target.frames.map((f) => f.previewUrl) : [target.previewUrl];
        for (const url of urls) {
          URL.revokeObjectURL(url);
          previewUrlsRef.current.delete(url);
        }
      }
      return prev.filter((d) => d.localId !== localId);
    });
  };

  const clearDrafts = () => {
    for (const ctrl of controllersRef.current.values()) ctrl.abort();
    controllersRef.current.clear();
    for (const draft of drafts) {
      const urls = draft.kind === 'video' ? draft.frames.map((f) => f.previewUrl) : [draft.previewUrl];
      for (const url of urls) {
        URL.revokeObjectURL(url);
        previewUrlsRef.current.delete(url);
      }
    }
    setDrafts([]);
    setUploadError('');
  };

  const retryDraft = (draft: DraftItem) => {
    if (draft.kind === 'image') {
      patchDraft(draft.localId, (d) => (d.kind === 'image' ? { ...d, status: 'uploading', error: undefined } : d));
      startImageUpload(draft.localId, draft.file);
      return;
    }
    void runVideoPipeline(draft.localId, draft.file, draft.groupId, draft.frames.length > 0);
  };

  const handlePaste = (event: ClipboardEvent<HTMLTextAreaElement>) => {
    if (!config.enabled) return;
    const items = event.clipboardData?.items;
    if (!items?.length) return;
    const files: File[] = [];
    for (const item of Array.from(items)) {
      if (item.kind !== 'file') continue;
      const file = item.getAsFile();
      if (file && (!file.type || file.type.startsWith('image/') || file.type.startsWith('video/'))) files.push(file);
    }
    if (files.length) {
      event.preventDefault();
      addFiles(files);
    }
  };

  const handleDrop = (event: DragEvent<HTMLDivElement>) => {
    if (!config.enabled) return;
    const files = Array.from(event.dataTransfer?.files ?? []).filter((f) => !f.type || f.type.startsWith('image/') || isVideoFile(f));
    if (!files.length) return;
    event.preventDefault();
    addFiles(files);
  };

  const busy = drafts.some((d) => d.status !== 'ready' && d.status !== 'error');
  const hasError = drafts.some((d) => d.status === 'error');
  const readyIds = drafts.flatMap((d) => {
    if (d.kind === 'image') return d.status === 'ready' && d.attachmentId ? [d.attachmentId] : [];
    if (d.status !== 'ready') return [];
    return d.frames.map((f) => f.attachmentId).filter((id): id is string => Boolean(id));
  });
  const canSend = !disabled && !sending && !busy && !hasError && (Boolean(value.trim()) || readyIds.length > 0);

  const submit = () => {
    if (!canSend) return;
    onSend(value.trim(), readyIds.length ? readyIds : undefined);
    clearDrafts();
  };

  return (
    <div
      className="chat-composer"
      onDragOver={(event) => { if (config.enabled) event.preventDefault(); }}
      onDrop={handleDrop}
    >
      {config.enabled && (drafts.length > 0 || uploadError) && (
        <div className="chat-draft-area">
          {drafts.length > 0 && (
            <div className="chat-draft-strip">
              {drafts.map((draft) => draft.kind === 'image' ? (
                <div
                  key={draft.localId}
                  className={`chat-draft-item is-${draft.status}`}
                  title={draft.status === 'error' ? `${draft.error}（点击重试）` : draft.filename}
                  onClick={() => { if (draft.status === 'error') retryDraft(draft); }}
                >
                  <img src={draft.previewUrl} alt={draft.filename} />
                  {draft.status === 'uploading' && (
                    <span className="chat-draft-overlay"><LoaderCircle size={16} className="spin" /></span>
                  )}
                  {draft.status === 'error' && (
                    <span className="chat-draft-overlay is-error"><AlertCircle size={16} /><small>重试</small></span>
                  )}
                  <button
                    type="button"
                    className="chat-draft-remove"
                    onClick={(event) => { event.stopPropagation(); removeDraft(draft.localId); }}
                    aria-label={`移除图片 ${draft.filename}`}
                  >
                    <X size={12} />
                  </button>
                </div>
              ) : (
                <div key={draft.localId} className={`chat-video-draft is-${draft.status}`}>
                  <div className="chat-video-draft-head">
                    <Film size={14} />
                    <strong title={draft.filename}>{draft.filename}</strong>
                    <span className="chat-video-draft-meta">
                      {draft.durationMs ? `${(draft.durationMs / 1000).toFixed(1)}s · ` : ''}
                      {draft.frames.length ? `${draft.frames.length} 帧关键画面` : '视频'}
                    </span>
                    <button
                      type="button"
                      className="chat-video-draft-remove"
                      onClick={() => removeDraft(draft.localId)}
                      aria-label={`移除视频 ${draft.filename}`}
                      title="移除视频"
                    >
                      <X size={13} />
                    </button>
                  </div>
                  {draft.frames.length > 0 && (
                    <div className="chat-video-draft-frames">
                      {draft.frames.map((f, idx) => (
                        <span className="chat-video-draft-frame" key={`${f.timestampMs}-${idx}`}>
                          <img src={f.previewUrl} alt={`第 ${idx + 1} 帧`} />
                          <small>{formatSec(f.timestampMs)}</small>
                        </span>
                      ))}
                    </div>
                  )}
                  {draft.status !== 'ready' && (
                    <button
                      type="button"
                      className={`chat-video-draft-status ${draft.status === 'error' ? 'is-error' : ''}`}
                      onClick={() => { if (draft.status === 'error') retryDraft(draft); }}
                      disabled={draft.status !== 'error'}
                    >
                      {draft.status === 'error'
                        ? <><AlertCircle size={12} /> <span>{draft.error}（点击重试）</span></>
                        : <><LoaderCircle size={12} className="spin" /> <span>{draft.progressText}</span></>}
                    </button>
                  )}
                </div>
              ))}
            </div>
          )}
          {uploadError && (
            <div className="chat-upload-error" role="alert">
              <span>{uploadError}</span>
              <button type="button" onClick={() => setUploadError('')} aria-label="关闭提示"><X size={12} /></button>
            </div>
          )}
        </div>
      )}
      <textarea
        value={value}
        onChange={(event) => onChange(event.target.value)}
        onPaste={handlePaste}
        onKeyDown={(event) => {
          if (event.key === 'Enter' && !event.shiftKey && !event.nativeEvent.isComposing) {
            event.preventDefault();
            submit();
          }
        }}
        placeholder={
          sending || disabled ? '请等待当前操作完成…' : '描述现象、发生时间和版本，粘贴日志、截图或录屏（MP4/MOV/WebM）…'
        }
        disabled={disabled || sending}
        rows={2}
        aria-label="消息输入框"
      />
      <input
        ref={fileInputRef}
        type="file"
        accept={ACCEPT_STRING}
        multiple
        style={{ display: 'none' }}
        onChange={(event) => {
          const files = Array.from(event.target.files ?? []);
          event.target.value = '';
          addFiles(files);
        }}
      />
      <div className="chat-composer-actions">
        {toolbarExtra}
        {config.enabled && (
          <MagneticButton
            type="button"
            className="chat-attach-button"
            onClick={() => fileInputRef.current?.click()}
            disabled={disabled || sending || drafts.length >= config.maxFiles || (drafts.length > 0 && drafts.some((d) => d.kind === 'video'))}
            title="上传截图或录屏（支持粘贴/拖拽；图片最多 4 张，或 1 个视频自动抽关键帧）"
            aria-label="上传图片或视频"
          >
            <ImagePlus size={15} />
          </MagneticButton>
        )}
        <span className="chat-composer-spacer" />
        {busy && <span className="chat-upload-hint">附件处理中…</span>}
        {hasError && <span className="chat-upload-hint">请重试或移除失败附件</span>}
        {sending ? (
          <MagneticButton
            type="button"
            className="chat-stop-button"
            onClick={onStop}
            title="停止当前回复"
          >
            <Square size={14} />
            <span>停止</span>
          </MagneticButton>
        ) : (
          <MagneticButton
            type="button"
            className="chat-send-button"
            onClick={submit}
            disabled={!canSend}
          >
            <SendHorizonal size={15} />
            <span>发送</span>
          </MagneticButton>
        )}
      </div>
    </div>
  );
}
