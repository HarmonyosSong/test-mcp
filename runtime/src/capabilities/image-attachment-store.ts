import { createRequire } from 'node:module';
import { createHash, randomUUID } from 'node:crypto';
import { chmod, mkdir, readFile, rename, writeFile } from 'node:fs/promises';
import path from 'node:path';

import type { RuntimeConfig } from '../config.js';
import { cosUploadEnabled } from '../config.js';
import type { ChatAttachment, VideoFrameMeta } from '../domain/schemas.js';
import { ChatAttachmentSchema } from '../domain/schemas.js';
import { extractCosSignedUrl } from './cos-store.js';

const require = createRequire(import.meta.url);

export const IMAGE_MEDIA_TYPES = ['image/png', 'image/jpeg', 'image/webp'] as const;
export type ImageMediaType = (typeof IMAGE_MEDIA_TYPES)[number];

export const MAX_IMAGE_BYTES = 10 * 1024 * 1024;
export const MAX_IMAGE_DIMENSION = 8192;
export const MAX_IMAGE_PIXELS = 32_000_000;
export const MAX_ATTACHMENTS_PER_MESSAGE = 4;
export const MAX_VIDEO_FRAMES = 12;
export const MAX_VIDEO_SOURCE_BYTES = 200 * 1024 * 1024;
export const MAX_MODEL_IMAGES_PER_REQUEST = 12;
export const MAX_MODEL_IMAGE_BYTES = 40 * 1024 * 1024;

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const SAFE_OWNER_RE = /^[A-Za-z0-9_.-]{1,64}$/;

export type StoredImageAttachment = {
  meta: ChatAttachment;
  key: string;
};

type StoredImageRecord = {
  version: 1;
  owner: string;
  key: string;
  meta: ChatAttachment;
};

export interface ImageCosClient {
  putObject(params: Record<string, unknown>): Promise<unknown>;
  getObject(params: Record<string, unknown>): Promise<unknown>;
  getObjectUrl(params: Record<string, unknown>, callback: (err: Error | null, data: unknown) => void): void;
}

type ImageStoreConfig = Pick<
  RuntimeConfig,
  | 'cosSecretId'
  | 'cosSecretKey'
  | 'cosRegion'
  | 'cosBucket'
  | 'cosPrefix'
  | 'cosSignedUrlTtlSeconds'
  | 'dataRoot'
>;

export class ImageAttachmentError extends Error {
  constructor(
    message: string,
    public readonly status: 400 | 404 | 413 | 415 | 422 | 503,
  ) {
    super(message);
    this.name = 'ImageAttachmentError';
  }
}

export function ownerKeyForSubject(subject: string | null | undefined): string {
  const trimmed = (subject ?? '').trim();
  if (!trimmed) return 'local';
  if (SAFE_OWNER_RE.test(trimmed) && trimmed !== '.' && trimmed !== '..') return trimmed;
  return createHash('sha256').update(trimmed).digest('hex').slice(0, 32);
}

function formatForMediaType(mediaType: ImageMediaType): { ext: string } {
  if (mediaType === 'image/png') return { ext: '.png' };
  if (mediaType === 'image/jpeg') return { ext: '.jpg' };
  return { ext: '.webp' };
}

function assertDimensions(width: number, height: number): void {
  if (!Number.isInteger(width) || !Number.isInteger(height) || width < 1 || height < 1) {
    throw new ImageAttachmentError('图片尺寸无效', 422);
  }
  if (width > MAX_IMAGE_DIMENSION || height > MAX_IMAGE_DIMENSION) {
    throw new ImageAttachmentError(`图片单边长度不能超过 ${MAX_IMAGE_DIMENSION} 像素`, 422);
  }
  if (width * height > MAX_IMAGE_PIXELS) {
    throw new ImageAttachmentError('图片总像素不能超过 3200 万', 422);
  }
}

function inspectPng(buf: Buffer): { width: number; height: number } {
  const magic = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
  if (buf.length < 33 || !buf.subarray(0, 8).equals(magic)) {
    throw new ImageAttachmentError('PNG 文件头无效', 415);
  }
  let offset = 8;
  let width = 0;
  let height = 0;
  let sawIend = false;
  while (offset + 12 <= buf.length) {
    const length = buf.readUInt32BE(offset);
    const end = offset + 12 + length;
    if (end > buf.length) throw new ImageAttachmentError('PNG 数据块越界', 422);
    const type = buf.toString('ascii', offset + 4, offset + 8);
    if (offset === 8) {
      if (type !== 'IHDR' || length < 13) throw new ImageAttachmentError('PNG 缺少有效 IHDR', 422);
      width = buf.readUInt32BE(offset + 8);
      height = buf.readUInt32BE(offset + 12);
    }
    if (type === 'acTL') throw new ImageAttachmentError('不支持动图（APNG），请上传静态图片', 415);
    if (type === 'IEND') {
      sawIend = true;
      break;
    }
    offset = end;
  }
  if (!sawIend) throw new ImageAttachmentError('PNG 文件不完整（缺少 IEND）', 422);
  assertDimensions(width, height);
  return { width, height };
}

const JPEG_SOF_MARKERS = new Set([
  0xc0, 0xc1, 0xc2, 0xc3, 0xc5, 0xc6, 0xc7, 0xc9, 0xca, 0xcb, 0xcd, 0xce, 0xcf,
]);

function inspectJpeg(buf: Buffer): { width: number; height: number } {
  if (buf.length < 4 || buf[0] !== 0xff || buf[1] !== 0xd8) {
    throw new ImageAttachmentError('JPEG 文件头无效', 415);
  }
  if (buf[buf.length - 2] !== 0xff || buf[buf.length - 1] !== 0xd9) {
    throw new ImageAttachmentError('JPEG 文件不完整（缺少 EOI）', 422);
  }
  let offset = 2;
  while (offset < buf.length - 1) {
    if (buf[offset] !== 0xff) {
      offset += 1;
      continue;
    }
    while (offset < buf.length && buf[offset] === 0xff) offset += 1;
    if (offset >= buf.length) break;
    const marker = buf[offset]!;
    offset += 1;
    if (marker === 0xda || marker === 0xd9) break;
    if (marker === 0x01 || (marker >= 0xd0 && marker <= 0xd8)) continue;
    if (offset + 2 > buf.length) break;
    const segmentLength = buf.readUInt16BE(offset);
    if (segmentLength < 2 || offset + segmentLength > buf.length) {
      throw new ImageAttachmentError('JPEG 段长度越界', 422);
    }
    if (JPEG_SOF_MARKERS.has(marker)) {
      if (segmentLength < 7) throw new ImageAttachmentError('JPEG SOF 段无效', 422);
      const height = buf.readUInt16BE(offset + 3);
      const width = buf.readUInt16BE(offset + 5);
      assertDimensions(width, height);
      return { width, height };
    }
    offset += segmentLength;
  }
  throw new ImageAttachmentError('JPEG 缺少尺寸信息（SOF）', 422);
}

function inspectWebp(buf: Buffer): { width: number; height: number } {
  if (buf.length < 30 || buf.toString('ascii', 0, 4) !== 'RIFF' || buf.toString('ascii', 8, 12) !== 'WEBP') {
    throw new ImageAttachmentError('WebP 文件头无效', 415);
  }
  if (buf.readUInt32LE(4) + 8 > buf.length) {
    throw new ImageAttachmentError('WebP 声明长度越界', 422);
  }
  const fourcc = buf.toString('ascii', 12, 16);
  const chunkSize = buf.readUInt32LE(16);
  if (20 + chunkSize > buf.length) throw new ImageAttachmentError('WebP 数据块越界', 422);
  let width = 0;
  let height = 0;
  if (fourcc === 'VP8X') {
    if (chunkSize < 10) throw new ImageAttachmentError('WebP VP8X 块无效', 422);
    if (buf[20]! & 0x02) throw new ImageAttachmentError('不支持动图（WebP Animation），请上传静态图片', 415);
    width = 1 + buf.readUIntLE(24, 3);
    height = 1 + buf.readUIntLE(27, 3);
  } else if (fourcc === 'VP8 ') {
    if (chunkSize < 10 || buf[23] !== 0x9d || buf[24] !== 0x01 || buf[25] !== 0x2a) {
      throw new ImageAttachmentError('WebP VP8 帧头无效', 422);
    }
    width = buf.readUInt16LE(26) & 0x3fff;
    height = buf.readUInt16LE(28) & 0x3fff;
  } else if (fourcc === 'VP8L') {
    if (chunkSize < 5 || buf[20] !== 0x2f) throw new ImageAttachmentError('WebP VP8L 帧头无效', 422);
    const bits = buf.readUInt32LE(21);
    width = (bits & 0x3fff) + 1;
    height = ((bits >>> 14) & 0x3fff) + 1;
  } else {
    throw new ImageAttachmentError('无法识别的 WebP 编码格式', 415);
  }
  assertDimensions(width, height);
  return { width, height };
}

export function inspectImageBytes(buf: Buffer): { mediaType: ImageMediaType; width: number; height: number } {
  if (!buf.length) throw new ImageAttachmentError('图片内容为空', 422);
  if (buf.length > MAX_IMAGE_BYTES) throw new ImageAttachmentError('单张图片不能超过 10MB', 413);
  if (buf.length >= 4 && buf[0] === 0x89 && buf[1] === 0x50) {
    const { width, height } = inspectPng(buf);
    return { mediaType: 'image/png', width, height };
  }
  if (buf.length >= 3 && buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) {
    const { width, height } = inspectJpeg(buf);
    return { mediaType: 'image/jpeg', width, height };
  }
  if (buf.length >= 12 && buf.toString('ascii', 0, 4) === 'RIFF' && buf.toString('ascii', 8, 12) === 'WEBP') {
    const { width, height } = inspectWebp(buf);
    return { mediaType: 'image/webp', width, height };
  }
  throw new ImageAttachmentError('仅支持 PNG、JPEG、WebP 格式的静态图片', 415);
}

function cleanFilename(raw: string, ext: string): string {
  let name = raw;
  try {
    name = decodeURIComponent(raw);
  } catch {
    // 保留原始文件名
  }
  const base = path.basename(name.replace(/\\/g, '/'))
    .replace(/[\u0000-\u001f\u007f]/g, '')
    .trim()
    .replace(/\.[^.]*$/, '')
    .slice(0, 80) || 'image';
  return `${base}${ext}`;
}

function createDefaultCosClient(config: ImageStoreConfig): ImageCosClient {
  const COS = require('cos-nodejs-sdk-v5') as new (options: Record<string, unknown>) => ImageCosClient;
  return new COS({
    SecretId: config.cosSecretId,
    SecretKey: config.cosSecretKey,
    Timeout: 30_000,
  });
}

function toBuffer(value: unknown): Buffer {
  if (Buffer.isBuffer(value)) return value;
  if (value instanceof Uint8Array) return Buffer.from(value);
  if (typeof value === 'string') return Buffer.from(value);
  throw new Error('COS getObject returned unexpected Body type');
}

export class ImageAttachmentStore {
  private clientInstance?: ImageCosClient;

  constructor(
    private readonly options: {
      config: ImageStoreConfig;
      client?: ImageCosClient;
    },
  ) {
    this.clientInstance = options.client;
  }

  get enabled(): boolean {
    return cosUploadEnabled(this.options.config);
  }

  private client(): ImageCosClient {
    if (!this.clientInstance) this.clientInstance = createDefaultCosClient(this.options.config);
    return this.clientInstance;
  }

  private metadataFile(ownerKey: string, id: string): string {
    if (!UUID_RE.test(id)) throw new ImageAttachmentError('附件 ID 无效', 404);
    return path.resolve(this.options.config.dataRoot, 'attachments', ownerKey, `${id}.json`);
  }

  async put(
    ownerSubject: string | null | undefined,
    rawFilename: string,
    body: Buffer,
    declaredContentType?: string,
    videoFrame?: VideoFrameMeta,
  ): Promise<StoredImageAttachment> {
    if (!this.enabled) throw new ImageAttachmentError('图片存储（COS）尚未配置', 503);
    const inspected = inspectImageBytes(body);
    const declared = (declaredContentType ?? '').split(';', 1)[0]!.trim().toLowerCase();
    if (declared && declared !== 'application/octet-stream' && declared !== inspected.mediaType) {
      throw new ImageAttachmentError(`Content-Type（${declared}）与图片实际格式（${inspected.mediaType}）不一致`, 415);
    }
    const id = randomUUID();
    const ownerKey = ownerKeyForSubject(ownerSubject);
    const { ext } = formatForMediaType(inspected.mediaType);
    const month = new Intl.DateTimeFormat('en-CA', {
      timeZone: 'Asia/Shanghai',
      year: 'numeric',
      month: '2-digit',
    }).format(new Date());
    const prefix = this.options.config.cosPrefix.replace(/\/+$/, '');
    const key = `${prefix}/images/${ownerKey}/${month}/${id}${ext}`;
    await this.client().putObject({
      Bucket: this.options.config.cosBucket,
      Region: this.options.config.cosRegion,
      Key: key,
      Body: body,
      ContentType: inspected.mediaType,
      ContentDisposition: 'inline',
      CacheControl: 'private, no-store',
    });
    const meta: ChatAttachment = {
      id,
      kind: videoFrame ? 'video_frame' : 'image',
      filename: cleanFilename(rawFilename || `image${ext}`, ext),
      media_type: inspected.mediaType,
      size: body.byteLength,
      width: inspected.width,
      height: inspected.height,
      url: `/api/attachments/${id}`,
      ...(videoFrame ? { video: videoFrame } : {}),
    };
    const record: StoredImageRecord = { version: 1, owner: ownerKey, key, meta };
    const file = this.metadataFile(ownerKey, id);
    await mkdir(path.dirname(file), { recursive: true, mode: 0o700 });
    const tmp = `${file}.${process.pid}.tmp`;
    await writeFile(tmp, JSON.stringify(record), { mode: 0o600 });
    await chmod(tmp, 0o600);
    await rename(tmp, file);
    return { meta, key };
  }

  async get(ownerSubject: string | null | undefined, id: string): Promise<StoredImageAttachment | null> {
    if (!this.enabled || !UUID_RE.test(id)) return null;
    const ownerKey = ownerKeyForSubject(ownerSubject);
    let raw: string;
    try {
      raw = await readFile(this.metadataFile(ownerKey, id), 'utf8');
    } catch {
      return null;
    }
    try {
      const parsed = JSON.parse(raw) as Partial<StoredImageRecord>;
      const meta = ChatAttachmentSchema.safeParse(parsed.meta);
      if (!meta.success || parsed.owner !== ownerKey || meta.data.id !== id) return null;
      if (typeof parsed.key !== 'string') return null;
      const expectedPrefix = `${this.options.config.cosPrefix.replace(/\/+$/, '')}/images/${ownerKey}/`;
      const { ext } = formatForMediaType(meta.data.media_type);
      if (!parsed.key.startsWith(expectedPrefix) || !parsed.key.endsWith(ext) || parsed.key.includes('..')) {
        return null;
      }
      return { meta: meta.data, key: parsed.key };
    } catch {
      return null;
    }
  }

  async readBytes(ownerSubject: string | null | undefined, id: string): Promise<{ bytes: Buffer; meta: ChatAttachment } | null> {
    const stored = await this.get(ownerSubject, id);
    if (!stored) return null;
    const result = await this.client().getObject({
      Bucket: this.options.config.cosBucket,
      Region: this.options.config.cosRegion,
      Key: stored.key,
    }) as { Body?: unknown };
    return { bytes: toBuffer(result?.Body), meta: stored.meta };
  }

  async signedUrlForKey(key: string): Promise<string> {
    return new Promise<string>((resolve, reject) => {
      this.client().getObjectUrl(
        {
          Bucket: this.options.config.cosBucket,
          Region: this.options.config.cosRegion,
          Key: key,
          Method: 'GET',
          Sign: true,
          Expires: this.options.config.cosSignedUrlTtlSeconds,
        },
        (err, data) => {
          if (err) reject(err);
          else {
            try {
              resolve(extractCosSignedUrl(data));
            } catch (extractError) {
              reject(extractError);
            }
          }
        },
      );
    });
  }

  async signedUrl(ownerSubject: string | null | undefined, id: string): Promise<string | null> {
    const stored = await this.get(ownerSubject, id);
    if (!stored) return null;
    return this.signedUrlForKey(stored.key);
  }
}
