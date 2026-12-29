import { createTool } from '@mastra/core/tools';
import type { Processor, ProcessLLMRequestArgs, ProcessLLMRequestResult } from '@mastra/core/processors';
import { z } from 'zod';

import type { ChatAttachment } from '../domain/schemas.js';
import {
  MAX_MODEL_IMAGES_PER_REQUEST,
  MAX_MODEL_IMAGE_BYTES,
  type ImageAttachmentStore,
  type StoredImageAttachment,
} from '../capabilities/image-attachment-store.js';

const IMAGE_MARKER_PATTERN = '\\[用户图片附件 id=([0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12})\\]';
const IMAGE_MARKER_HINT = '[用户图片附件 id=';

export function imageMarkerFor(id: string): string {
  return `[用户图片附件 id=${id}]`;
}

type AttachmentFrameDescriptor = Pick<ChatAttachment, 'id'> & Partial<Pick<ChatAttachment, 'kind' | 'video'>>;

export function modelContentWithImages(
  text: string,
  attachments?: ReadonlyArray<AttachmentFrameDescriptor>,
): string {
  if (!attachments?.length) return text;
  const hasVideoMeta = (item: AttachmentFrameDescriptor): item is AttachmentFrameDescriptor & { video: NonNullable<ChatAttachment['video']> } =>
    item.kind === 'video_frame' && Boolean(item.video);
  const videoFrames = attachments.filter(hasVideoMeta);
  const plainImages = attachments.filter((item) => !hasVideoMeta(item));

  const blocks: string[] = [];
  if (plainImages.length) {
    blocks.push(plainImages.map((item) => imageMarkerFor(item.id)).join('\n'));
  }
  if (videoFrames.length) {
    const sorted = [...videoFrames].sort((a, b) =>
      a.video.timestamp_ms - b.video.timestamp_ms || a.video.index - b.video.index);
    const durationSec = (sorted[0]!.video.duration_ms / 1000).toFixed(1);
    blocks.push(`[用户视频关键帧序列：文件="${sorted[0]!.video.filename}"，总时长 ${durationSec}s，按播放顺序抽取 ${sorted.length} 帧关键画面如下]`);
    for (const [index, item] of sorted.entries()) {
      const sec = (item.video.timestamp_ms / 1000).toFixed(1);
      blocks.push(`第${index + 1}帧（${sec}s）${imageMarkerFor(item.id)}`);
    }
  }

  const body = text.trim() ? text : '请查看上传的图片或视频画面';
  return `${body}\n\n${blocks.join('\n\n')}`;
}

export function collectConversationImageIds(
  messages: ReadonlyArray<{ role: string; attachments?: ReadonlyArray<{ id: string }> }>,
): Set<string> {
  const ids = new Set<string>();
  for (const message of messages) {
    if (message.role !== 'user' || !Array.isArray(message.attachments)) continue;
    for (const item of message.attachments) ids.add(item.id.toLowerCase());
  }
  return ids;
}

type TextOrMarker = { type: 'text'; text: string } | { type: 'marker'; id: string };

function splitImageMarkers(text: string): TextOrMarker[] {
  const segments = text.split(new RegExp(IMAGE_MARKER_PATTERN, 'g'));
  const out: TextOrMarker[] = [];
  for (let index = 0; index < segments.length; index += 1) {
    const segment = segments[index]!;
    if (index % 2 === 1) out.push({ type: 'marker', id: segment.toLowerCase() });
    else if (segment) out.push({ type: 'text', text: segment });
  }
  return out;
}

type SelectedImage = {
  id: string;
  url: URL;
  mediaType: string;
  filename: string;
};

function isReadImageToolResult(part: unknown): part is {
  type: 'tool-result';
  toolCallId: string;
  toolName: string;
  output: { type: string; value: unknown };
} & Record<string, unknown> {
  if (!part || typeof part !== 'object') return false;
  const record = part as Record<string, unknown>;
  return record.type === 'tool-result'
    && record.toolName === 'read_uploaded_image'
    && !!record.output
    && typeof record.output === 'object'
    && typeof (record.output as { value?: unknown }).value === 'string';
}

/**
 * 出站模型请求前最后一刻把纯文本图片标记换成 COS 预签名图片 part。
 * 挂在 Mastra processLLMRequest：只改发给 provider 的 prompt 副本，不污染 messageList / messages_state。
 * 历史与工具结果中只出现 [用户图片附件 id=<uuid>]，从不落 base64 或预签名 URL。
 */
export class ImageInputProcessor implements Processor<'image-attachments'> {
  readonly id = 'image-attachments' as const;
  readonly name = 'Image Attachments';

  constructor(private readonly options: {
    store: ImageAttachmentStore;
    ownerSubject?: string | null;
    allowedIds?: ReadonlySet<string>;
    maxImages?: number;
    maxBytes?: number;
  }) {}

  async processLLMRequest({ prompt }: ProcessLLMRequestArgs): Promise<ProcessLLMRequestResult> {
    const store = this.options.store;
    if (!store.enabled) return undefined;

    type CandidateRef = { id: string; source: 'user' | 'tool' };
    const orderedOccurrences: CandidateRef[] = [];
    for (const message of prompt) {
      if (message.role === 'user') {
        for (const part of message.content) {
          if (part.type !== 'text' || !part.text.includes(IMAGE_MARKER_HINT)) continue;
          for (const seg of splitImageMarkers(part.text)) {
            if (seg.type === 'marker') orderedOccurrences.push({ id: seg.id, source: 'user' });
          }
        }
      } else if (message.role === 'tool') {
        for (const part of message.content) {
          if (!isReadImageToolResult(part) || !(part.output.value as string).includes(IMAGE_MARKER_HINT)) continue;
          for (const seg of splitImageMarkers(part.output.value as string)) {
            if (seg.type === 'marker') orderedOccurrences.push({ id: seg.id, source: 'tool' });
          }
        }
      }
    }
    if (!orderedOccurrences.length) return undefined;

    const maxImages = this.options.maxImages ?? MAX_MODEL_IMAGES_PER_REQUEST;
    const maxBytes = this.options.maxBytes ?? MAX_MODEL_IMAGE_BYTES;
    const allowedIds = this.options.allowedIds;
    const ownerSubject = this.options.ownerSubject;

    const lookupCache = new Map<string, Promise<StoredImageAttachment | null>>();
    const lookup = (id: string): Promise<StoredImageAttachment | null> => {
      let pending = lookupCache.get(id);
      if (!pending) {
        pending = store.get(ownerSubject, id).catch(() => null);
        lookupCache.set(id, pending);
      }
      return pending;
    };

    // 从最新出现位置往最旧挑：模型刚调 read_uploaded_image 的图片天然优先于很早以前上传的旧图。
    const newestFirstIds: string[] = [];
    const seenIds = new Set<string>();
    for (let index = orderedOccurrences.length - 1; index >= 0; index -= 1) {
      const { id } = orderedOccurrences[index]!;
      if (seenIds.has(id)) continue;
      seenIds.add(id);
      newestFirstIds.push(id);
    }

    const selectedMap = new Map<string, SelectedImage>();
    let totalBytes = 0;
    for (const id of newestFirstIds) {
      if (selectedMap.size >= maxImages) break;
      if (allowedIds && !allowedIds.has(id)) continue;
      const stored = await lookup(id);
      if (!stored) continue;
      if (totalBytes + stored.meta.size > maxBytes) continue;
      try {
        const signedUrl = await store.signedUrlForKey(stored.key);
        selectedMap.set(id, {
          id,
          url: new URL(signedUrl),
          mediaType: stored.meta.media_type,
          filename: stored.meta.filename,
        });
        totalBytes += stored.meta.size;
      } catch {
        // 单张签名失败降级为占位文本，不阻断整个模型请求。
      }
    }
    if (!selectedMap.size) return undefined;

    type ModelMessage = ProcessLLMRequestArgs['prompt'][number];
    type ModelContentPart = Extract<ModelMessage, { role: 'user' }>['content'][number];
    const nextPrompt: ModelMessage[] = [];
    const emittedFileIds = new Set<string>();

    const filePartFor = (image: SelectedImage): ModelContentPart => ({
      type: 'file',
      data: image.url,
      mediaType: image.mediaType,
      filename: image.filename,
    });

    for (let index = 0; index < prompt.length; index += 1) {
      const message = prompt[index]!;
      if (message.role === 'user') {
        const hasMarkers = message.content.some((part) => part.type === 'text' && part.text.includes(IMAGE_MARKER_HINT));
        if (!hasMarkers) {
          nextPrompt.push(message);
          continue;
        }
        const content: ModelContentPart[] = [];
        for (const part of message.content) {
          if (part.type !== 'text' || !part.text.includes(IMAGE_MARKER_HINT)) {
            content.push(part);
            continue;
          }
          for (const seg of splitImageMarkers(part.text)) {
            if (seg.type === 'text') {
              content.push({ type: 'text', text: seg.text });
              continue;
            }
            const image = selectedMap.get(seg.id);
            if (!image) {
              content.push({
                type: 'text',
                text: `[用户图片 id=${seg.id} 本次未附带，需要查看时调用 read_uploaded_image]`,
              });
              continue;
            }
            content.push({ type: 'text', text: `[用户图片 id=${seg.id}]` });
            if (!emittedFileIds.has(seg.id)) {
              content.push(filePartFor(image));
              emittedFileIds.add(seg.id);
            }
          }
        }
        nextPrompt.push({ ...message, content });
        continue;
      }

      if (message.role === 'tool') {
        const toolBlockIds: string[] = [];
        const toolBlockSeen = new Set<string>();
        while (index < prompt.length && prompt[index]!.role === 'tool') {
          const toolMessage = prompt[index]! as Extract<ModelMessage, { role: 'tool' }>;
          const content = toolMessage.content.map((part) => {
            if (!isReadImageToolResult(part) || !(part.output.value as string).includes(IMAGE_MARKER_HINT)) return part;
            const rewritten = (part.output.value as string).replace(
              new RegExp(IMAGE_MARKER_PATTERN, 'g'),
              (_match, rawId: string) => {
                const id = rawId.toLowerCase();
                if (!selectedMap.has(id)) return `[用户图片 id=${id} 当前不可用或未附带]`;
                if (!toolBlockSeen.has(id)) {
                  toolBlockSeen.add(id);
                  toolBlockIds.push(id);
                }
                return `[用户图片 id=${id} 已随请求附带]`;
              },
            );
            return { ...part, output: { type: 'text' as const, value: rewritten } };
          });
          nextPrompt.push({ ...toolMessage, content });
          index += 1;
        }
        index -= 1;
        const extraParts: ModelContentPart[] = [];
        for (const id of toolBlockIds) {
          if (emittedFileIds.has(id)) continue;
          const image = selectedMap.get(id)!;
          extraParts.push({ type: 'text', text: `[用户图片 id=${id}]` }, filePartFor(image));
          emittedFileIds.add(id);
        }
        if (extraParts.length) {
          nextPrompt.push({
            role: 'user',
            content: [{ type: 'text', text: '以下是 read_uploaded_image 请求查看的用户图片：' }, ...extraParts],
          });
        }
        continue;
      }

      nextPrompt.push(message);
    }

    return { prompt: nextPrompt };
  }
}

export function createReadUploadedImageTool(options: {
  store: ImageAttachmentStore;
  ownerSubject?: string | null;
  allowedIds: ReadonlySet<string>;
}) {
  return createTool({
    id: 'read_uploaded_image',
    description:
      '读取并查看当前会话中用户上传过的图片。参数 attachment_id 取自上下文中的图片 id；' +
      '返回图片标记后，系统会在下一次模型请求中把对应图片展示给你。',
    inputSchema: z.object({
      attachment_id: z.string().uuid(),
    }),
    execute: async ({ attachment_id }) => {
      const id = attachment_id.toLowerCase();
      if (!options.allowedIds.has(id)) {
        return { isError: true, error: '该图片 ID 不属于当前会话的用户附件，无法读取。' };
      }
      const stored = await options.store.get(options.ownerSubject, id).catch(() => null);
      if (!stored) {
        return { isError: true, error: '图片附件不存在或已清理，无法读取。' };
      }
      return imageMarkerFor(id);
    },
  });
}
