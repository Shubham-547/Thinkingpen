import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import sharp from 'sharp';
import { updateContentFileThumbPathMongo } from '../db/mongo/repositories/content.ts';
import { enqueueBackgroundJob } from './jobs.ts';
import { getStorageRoot } from './security.ts';

// Constrain libvips cache & threads so Render 512MB/1vCPU containers never spike RAM
sharp.cache({ memory: 24, files: 10, items: 40 });
sharp.concurrency(2);

const ALLOWED_WIDTHS = [320, 480, 768, 960, 1280];

export function getThumbsRoot(): string {
  const dir = path.join(getStorageRoot(), '.thumbs');
  if (!fs.existsSync(dir)) {
    fs.mkdirSync(dir, { recursive: true });
  }
  return dir;
}

export function getChunksRoot(): string {
  const dir = path.join(getStorageRoot(), '.chunks');
  if (!fs.existsSync(dir)) {
    fs.mkdirSync(dir, { recursive: true });
  }
  return dir;
}

/**
 * Computes streaming SHA-256 hash of a file on disk without loading the whole file into RAM.
 */
export function computeFileSha256(filePath: string): Promise<string> {
  return new Promise((resolve, reject) => {
    const hash = crypto.createHash('sha256');
    const stream = fs.createReadStream(filePath);
    stream.on('data', (chunk) => hash.update(chunk));
    stream.on('end', () => resolve(hash.digest('hex')));
    stream.on('error', reject);
  });
}

const DANGEROUS_ZIP_EXTENSIONS = new Set([
  '.exe', '.bat', '.cmd', '.com', '.sh', '.ps1', '.psm1', '.vbs', '.vbe',
  '.js', '.jse', '.wsf', '.wsh', '.msi', '.msp', '.dll', '.scr', '.jar',
  '.hta', '.pif', '.cpl', '.reg', '.apk', '.deb', '.rpm', '.appimage',
]);

export async function inspectZipArchiveSecurity(
  filePath: string
): Promise<{ valid: boolean; reason?: string; entriesCount?: number }> {
  let fd: number | null = null;
  try {
    fd = fs.openSync(filePath, 'r');
    const stat = fs.fstatSync(fd);
    const fileSize = stat.size;
    if (fileSize < 22) {
      return { valid: false, reason: 'Archive is corrupted or too small to be a valid ZIP container.' };
    }

    const tailLen = Math.min(fileSize, 66_000);
    const tailBuf = Buffer.alloc(tailLen);
    fs.readSync(fd, tailBuf, 0, tailLen, fileSize - tailLen);

    // Find End of Central Directory (0x06054b50) from the end
    let eocdPos = -1;
    for (let i = tailLen - 22; i >= 0; i -= 1) {
      if (
        tailBuf[i] === 0x50 &&
        tailBuf[i + 1] === 0x4b &&
        tailBuf[i + 2] === 0x05 &&
        tailBuf[i + 3] === 0x06
      ) {
        const commentLen = tailBuf.readUInt16LE(i + 20);
        if (i + 22 + commentLen === tailLen) {
          eocdPos = i;
          break;
        }
      }
    }

    if (eocdPos < 0) {
      return { valid: false, reason: 'Invalid or truncated ZIP End-of-Central-Directory record.' };
    }

    const totalEntries = tailBuf.readUInt16LE(eocdPos + 10);
    const cdSize = tailBuf.readUInt32LE(eocdPos + 12);
    const cdOffset = tailBuf.readUInt32LE(eocdPos + 16);

    if (totalEntries > 500) {
      return { valid: false, reason: `Archive contains too many entries (${totalEntries}; max 500).` };
    }
    if (cdSize > 5 * 1024 * 1024 || cdOffset + cdSize > fileSize) {
      return { valid: false, reason: 'Malformed ZIP Central Directory bounds.' };
    }

    const cdBuf = Buffer.alloc(cdSize);
    fs.readSync(fd, cdBuf, 0, cdSize, cdOffset);

    let cursor = 0;
    let parsedEntries = 0;
    let totalUncompressed = 0;

    while (cursor + 46 <= cdSize) {
      if (
        cdBuf[cursor] !== 0x50 ||
        cdBuf[cursor + 1] !== 0x4b ||
        cdBuf[cursor + 2] !== 0x01 ||
        cdBuf[cursor + 3] !== 0x02
      ) {
        return { valid: false, reason: 'Corrupted ZIP Central Directory entry signature.' };
      }

      const compressedSize = cdBuf.readUInt32LE(cursor + 20);
      const uncompressedSize = cdBuf.readUInt32LE(cursor + 24);
      const nameLen = cdBuf.readUInt16LE(cursor + 28);
      const extraLen = cdBuf.readUInt16LE(cursor + 30);
      const commentLen = cdBuf.readUInt16LE(cursor + 32);

      const headerTotalLen = 46 + nameLen + extraLen + commentLen;
      if (cursor + headerTotalLen > cdSize) {
        return { valid: false, reason: 'Truncated ZIP entry header.' };
      }

      const entryName = cdBuf.subarray(cursor + 46, cursor + 46 + nameLen).toString('utf8');
      if (
        entryName.includes('\u0000') ||
        entryName.includes('..') ||
        entryName.startsWith('/') ||
        entryName.startsWith('\\') ||
        /^[a-zA-Z]:/.test(entryName)
      ) {
        return { valid: false, reason: `Unsafe path traversal entry detected in archive: ${entryName.slice(0, 80)}` };
      }

      const ext = path.extname(entryName).toLowerCase();
      if (ext && DANGEROUS_ZIP_EXTENSIONS.has(ext)) {
        return { valid: false, reason: `Executable or script file blocked inside archive: ${entryName.slice(0, 80)}` };
      }

      if (compressedSize > 0 && uncompressedSize / compressedSize > 120 && uncompressedSize > 10 * 1024 * 1024) {
        return { valid: false, reason: 'Suspicious compression ratio (potential ZIP bomb blocked).' };
      }

      totalUncompressed += uncompressedSize;
      if (totalUncompressed > 250 * 1024 * 1024) {
        return { valid: false, reason: 'Archive uncompressed payload exceeds 250MB safety limit.' };
      }

      parsedEntries += 1;
      cursor += headerTotalLen;
    }

    if (fileSize > 0 && totalUncompressed / fileSize > 100 && totalUncompressed > 25 * 1024 * 1024) {
      return { valid: false, reason: 'Archive total expansion ratio exceeds safety threshold.' };
    }

    return { valid: true, entriesCount: parsedEntries };
  } catch {
    return { valid: false, reason: 'Unable to inspect archive security metadata.' };
  } finally {
    if (fd !== null) {
      try {
        fs.closeSync(fd);
      } catch {}
    }
  }
}

/**
 * Validates binary magic-byte signatures on disk so spoofed Content-Type headers are rejected.
 */
export async function validateUploadedFileMagicBytes(
  filePath: string,
  mimeType: string
): Promise<{ valid: boolean; reason?: string }> {
  let fd: number | null = null;
  try {
    fd = fs.openSync(filePath, 'r');
    const buf = Buffer.alloc(32);
    const bytesRead = fs.readSync(fd, buf, 0, 32, 0);
    const head = buf.subarray(0, bytesRead);

    if (bytesRead === 0) {
      return { valid: false, reason: 'Uploaded file is empty.' };
    }

    if (mimeType === 'image/jpeg') {
      const ok = bytesRead >= 3 && head[0] === 0xff && head[1] === 0xd8 && head[2] === 0xff;
      return ok ? { valid: true } : { valid: false, reason: 'Invalid JPEG binary header.' };
    }
    if (mimeType === 'image/png') {
      const ok =
        bytesRead >= 8 &&
        head[0] === 0x89 &&
        head[1] === 0x50 &&
        head[2] === 0x4e &&
        head[3] === 0x47 &&
        head[4] === 0x0d &&
        head[5] === 0x0a &&
        head[6] === 0x1a &&
        head[7] === 0x0a;
      return ok ? { valid: true } : { valid: false, reason: 'Invalid PNG binary header.' };
    }
    if (mimeType === 'image/gif') {
      const sig = head.subarray(0, 6).toString('ascii');
      const ok = sig === 'GIF87a' || sig === 'GIF89a';
      return ok ? { valid: true } : { valid: false, reason: 'Invalid GIF binary header.' };
    }
    if (mimeType === 'image/webp') {
      const ok =
        bytesRead >= 12 &&
        head.subarray(0, 4).toString('ascii') === 'RIFF' &&
        head.subarray(8, 12).toString('ascii') === 'WEBP';
      return ok ? { valid: true } : { valid: false, reason: 'Invalid WebP binary header.' };
    }
    if (mimeType === 'application/pdf') {
      const ok = head.subarray(0, 5).toString('ascii') === '%PDF-';
      return ok ? { valid: true } : { valid: false, reason: 'Invalid PDF file signature.' };
    }
    if (mimeType === 'video/mp4' || mimeType === 'video/quicktime') {
      const ok = bytesRead >= 12 && head.subarray(4, 8).toString('ascii') === 'ftyp';
      return ok ? { valid: true } : { valid: false, reason: 'Invalid MP4/MOV container signature.' };
    }
    if (mimeType === 'video/webm') {
      const ok =
        bytesRead >= 4 &&
        head[0] === 0x1a &&
        head[1] === 0x45 &&
        head[2] === 0xdf &&
        head[3] === 0xa3;
      return ok ? { valid: true } : { valid: false, reason: 'Invalid WebM/EBML signature.' };
    }
    if (mimeType === 'application/msword' || mimeType === 'application/vnd.ms-powerpoint') {
      const ok =
        bytesRead >= 8 &&
        head[0] === 0xd0 &&
        head[1] === 0xcf &&
        head[2] === 0x11 &&
        head[3] === 0xe0 &&
        head[4] === 0xa1 &&
        head[5] === 0xb1 &&
        head[6] === 0x1a &&
        head[7] === 0xe1;
      return ok ? { valid: true } : { valid: false, reason: 'Invalid DOC/PPT compound document signature.' };
    }
    if (
      mimeType === 'application/vnd.openxmlformats-officedocument.wordprocessingml.document' ||
      mimeType === 'application/vnd.openxmlformats-officedocument.presentationml.presentation' ||
      mimeType === 'application/zip' ||
      mimeType === 'application/x-zip-compressed'
    ) {
      const ok =
        bytesRead >= 4 &&
        head[0] === 0x50 &&
        head[1] === 0x4b &&
        (head[2] === 0x03 || head[2] === 0x05 || head[2] === 0x07);
      if (!ok) {
        return { valid: false, reason: 'Invalid ZIP / Office archive signature.' };
      }
      fs.closeSync(fd);
      fd = null;
      return await inspectZipArchiveSecurity(filePath);
    }
    if (mimeType === 'text/plain' || mimeType === 'text/markdown') {
      const hasNull = head.includes(0x00);
      return !hasNull ? { valid: true } : { valid: false, reason: 'Binary content detected in text file.' };
    }

    return { valid: false, reason: `Unsupported MIME type: ${mimeType}` };
  } catch {
    return { valid: false, reason: 'Unable to inspect uploaded file signature.' };
  } finally {
    if (fd !== null) {
      try {
        fs.closeSync(fd);
      } catch {}
    }
  }
}

export function normalizeRequestedWidth(rawWidth: unknown): number | null {
  const w = Number(rawWidth);
  if (!Number.isFinite(w) || w <= 0) return null;
  for (const bucket of ALLOWED_WIDTHS) {
    if (w <= bucket) return bucket;
  }
  return 1280;
}

export function negotiateImageFormat(
  acceptHeader: string | undefined,
  explicitFmt: string | undefined
): 'avif' | 'webp' | null {
  const fmt = String(explicitFmt || '').toLowerCase();
  if (fmt === 'avif') return 'avif';
  if (fmt === 'webp') return 'webp';
  const accept = String(acceptHeader || '').toLowerCase();
  if (accept.includes('image/avif')) return 'avif';
  if (accept.includes('image/webp')) return 'webp';
  return null;
}

const inflightTransforms = new Map<string, Promise<string>>();

/**
 * Generates (and caches on disk) a resized WebP/AVIF variant of a local raster image.
 * Runs asynchronously on libuv worker threads via sharp without blocking the event loop.
 */
export async function getOrCreateOptimizedImageVariant(params: {
  sourcePath: string;
  cacheStem: string;
  width: number | null;
  format: 'avif' | 'webp';
}): Promise<{ filePath: string; contentType: string }> {
  const thumbsDir = getThumbsRoot();
  const safeStem = path.basename(params.cacheStem).replace(/[^a-zA-Z0-9._-]/g, '_');
  const suffix = params.width ? `${params.width}w` : 'orig';
  const outName = `${safeStem}.${suffix}.${params.format}`;
  const outPath = path.join(thumbsDir, outName);
  const contentType = params.format === 'avif' ? 'image/avif' : 'image/webp';

  if (fs.existsSync(outPath)) {
    return { filePath: outPath, contentType };
  }

  let task = inflightTransforms.get(outPath);
  if (!task) {
    task = (async () => {
      const tmpPath = `${outPath}.${crypto.randomBytes(4).toString('hex')}.tmp`;
      let pipeline = sharp(params.sourcePath, { failOn: 'none' }).rotate();
      if (params.width) {
        pipeline = pipeline.resize({ width: params.width, withoutEnlargement: true });
      }
      if (params.format === 'avif') {
        pipeline = pipeline.avif({ quality: 52, effort: 3 });
      } else {
        pipeline = pipeline.webp({ quality: 78, effort: 4 });
      }
      await pipeline.toFile(tmpPath);
      fs.renameSync(tmpPath, outPath);
      return outPath;
    })().finally(() => {
      inflightTransforms.delete(outPath);
    });
    inflightTransforms.set(outPath, task);
  }

  await task;
  return { filePath: outPath, contentType };
}

const DATA_IMAGE_URI_RE = /^data:(image\/(?:jpeg|jpg|png|webp|gif));base64,([A-Za-z0-9+/=\s]+)$/i;

export function getDataUriSourceExt(dataUri: string): { ext: string; mime: string } | null {
  const head = dataUri.slice(0, 64);
  const match = /^data:(image\/(?:jpeg|jpg|png|webp|gif));base64,/i.exec(head);
  if (!match) return null;
  const mime = match[1].toLowerCase() === 'image/jpg' ? 'image/jpeg' : match[1].toLowerCase();
  const ext =
    mime === 'image/jpeg'
      ? 'jpg'
      : mime === 'image/png'
      ? 'png'
      : mime === 'image/webp'
      ? 'webp'
      : 'gif';
  return { ext, mime };
}

export function findCachedDataUriVariant(params: {
  cacheStem: string;
  width: number | null;
  format: 'avif' | 'webp' | null;
  sourceExt: string;
}): { filePath: string; contentType: string } | null {
  const thumbsDir = getThumbsRoot();
  const safeStem = path.basename(params.cacheStem).replace(/[^a-zA-Z0-9._-]/g, '_');
  const isGif = params.sourceExt === 'gif';
  const targetFmt = isGif ? null : params.format;
  const targetWidth = isGif ? null : params.width;
  const outExt = targetFmt === 'avif' ? 'avif' : targetFmt === 'webp' ? 'webp' : params.sourceExt;
  const contentType =
    outExt === 'avif'
      ? 'image/avif'
      : outExt === 'webp'
      ? 'image/webp'
      : outExt === 'png'
      ? 'image/png'
      : outExt === 'gif'
      ? 'image/gif'
      : 'image/jpeg';
  const suffix = targetWidth ? `${targetWidth}w` : 'orig';
  const outPath = path.join(thumbsDir, `${safeStem}.${suffix}.${outExt}`);
  if (fs.existsSync(outPath)) {
    return { filePath: outPath, contentType };
  }
  return null;
}

function digestShort(raw: string): string {
  return crypto.createHash('sha1').update(raw).digest('hex').slice(0, 8);
}

/**
 * Replaces oversized DB-stored data:image/* cover strings with cacheable URL endpoints
 * without mutating original database rows.
 */
export function resolvePublicCoverUrl(contentId: number, rawUrl: string | null | undefined): string | null {
  if (!rawUrl || typeof rawUrl !== 'string') return null;
  const trimmed = rawUrl.trim();
  if (!trimmed) return null;
  if (trimmed.startsWith('data:image/')) {
    return `/api/catalog/covers/${contentId}?v=${digestShort(trimmed)}`;
  }
  return trimmed;
}

export const CUSTOM_S3_AVATAR_PREFIX = 'sp-s3-avatar:';

export function extractCustomS3AvatarKey(rawUrl: string | null | undefined): string | null {
  if (!rawUrl || typeof rawUrl !== 'string') return null;
  const trimmed = rawUrl.trim();
  if (!trimmed.startsWith(CUSTOM_S3_AVATAR_PREFIX)) return null;
  const key = trimmed.slice(CUSTOM_S3_AVATAR_PREFIX.length).trim();
  if (!key || key.includes('..') || key.includes('\\') || key.includes('\u0000')) return null;
  return key;
}

export function isOwnedSafeAvatarKey(userId: number, objectKey: string): boolean {
  if (!Number.isInteger(userId) || userId <= 0) return false;
  const expectedPrefix = `avatars/${userId}/`;
  if (!objectKey.startsWith(expectedPrefix)) return false;
  if (objectKey.includes('..') || objectKey.includes('\\') || objectKey.includes('\u0000')) return false;
  const filePart = objectKey.slice(expectedPrefix.length);
  return /^[0-9a-zA-Z_-]+\.(jpg|jpeg|png|webp)$/.test(filePart);
}

export function getAvatarContentTypeFromKey(objectKey: string): 'image/jpeg' | 'image/png' | 'image/webp' {
  const lower = String(objectKey || '').toLowerCase();
  if (lower.endsWith('.jpg') || lower.endsWith('.jpeg')) return 'image/jpeg';
  if (lower.endsWith('.png')) return 'image/png';
  return 'image/webp';
}

export function isCustomUploadedAvatar(rawUrl: string | null | undefined): boolean {
  if (!rawUrl || typeof rawUrl !== 'string') return false;
  const trimmed = rawUrl.trim();
  return trimmed.startsWith(CUSTOM_S3_AVATAR_PREFIX) || trimmed.startsWith('data:image/');
}

/**
 * Replaces DB-stored data:image/* and private S3 user avatars with cacheable URL endpoints.
 */
export function resolvePublicAvatarUrl(userId: number, rawUrl: string | null | undefined): string | null {
  if (!rawUrl || typeof rawUrl !== 'string') return null;
  const trimmed = rawUrl.trim();
  if (!trimmed) return null;
  if (trimmed.startsWith('data:image/') || trimmed.startsWith(CUSTOM_S3_AVATAR_PREFIX)) {
    return `/api/catalog/avatars/${userId}?v=${digestShort(trimmed)}`;
  }
  return trimmed;
}

/**
 * Decodes a data:image/* base64 URI once, transforms to WebP/AVIF via Sharp off-thread,
 * and caches the resulting binary on disk inside .thumbs/.
 */
export async function getOrCreateDataUriVariant(params: {
  dataUri: string;
  cacheStem: string;
  width: number | null;
  format: 'avif' | 'webp' | null;
}): Promise<{ filePath: string; contentType: string }> {
  const match = DATA_IMAGE_URI_RE.exec(params.dataUri.trim());
  if (!match) {
    throw new Error('Invalid or unsupported image data URI.');
  }
  const sourceMime = match[1].toLowerCase() === 'image/jpg' ? 'image/jpeg' : match[1].toLowerCase();
  const base64Body = match[2].replace(/\s+/g, '');

  const thumbsDir = getThumbsRoot();
  const safeStem = path.basename(params.cacheStem).replace(/[^a-zA-Z0-9._-]/g, '_');

  const isGif = sourceMime === 'image/gif';
  const targetFmt = isGif ? null : params.format;
  const targetWidth = isGif ? null : params.width;

  let outExt = 'bin';
  let outMime = sourceMime;
  if (targetFmt === 'avif') {
    outExt = 'avif';
    outMime = 'image/avif';
  } else if (targetFmt === 'webp') {
    outExt = 'webp';
    outMime = 'image/webp';
  } else if (sourceMime === 'image/jpeg') {
    outExt = 'jpg';
  } else if (sourceMime === 'image/png') {
    outExt = 'png';
  } else if (sourceMime === 'image/webp') {
    outExt = 'webp';
  } else if (sourceMime === 'image/gif') {
    outExt = 'gif';
  }

  const suffix = targetWidth ? `${targetWidth}w` : 'orig';
  const outPath = path.join(thumbsDir, `${safeStem}.${suffix}.${outExt}`);

  if (fs.existsSync(outPath)) {
    return { filePath: outPath, contentType: outMime };
  }

  let task = inflightTransforms.get(outPath);
  if (!task) {
    task = (async () => {
      const buf = Buffer.from(base64Body, 'base64');
      if (!buf.length) {
        throw new Error('Empty image data URI.');
      }
      const tmpPath = `${outPath}.${crypto.randomBytes(4).toString('hex')}.tmp`;
      if (!targetFmt && !targetWidth) {
        await fs.promises.writeFile(tmpPath, buf);
      } else {
        let pipeline = sharp(buf, { failOn: 'none' }).rotate();
        if (targetWidth) {
          pipeline = pipeline.resize({ width: targetWidth, withoutEnlargement: true });
        }
        if (targetFmt === 'avif') {
          pipeline = pipeline.avif({ quality: 52, effort: 3 });
        } else if (targetFmt === 'webp') {
          pipeline = pipeline.webp({ quality: 78, effort: 4 });
        }
        await pipeline.toFile(tmpPath);
      }
      fs.renameSync(tmpPath, outPath);
      return outPath;
    })().finally(() => {
      inflightTransforms.delete(outPath);
    });
    inflightTransforms.set(outPath, task);
  }

  await task;
  return { filePath: outPath, contentType: outMime };
}

/**
 * Compresses inline manuscript editor images to bounded WebP (max 1200px) so HTML bodies remain compact.
 */
export async function optimizeEditorImageBuffer(
  input: Buffer,
  mimeType: string
): Promise<{ buffer: Buffer; mimeType: string; ext: string }> {
  if (mimeType === 'image/gif') {
    return { buffer: input, mimeType: 'image/gif', ext: '.gif' };
  }
  const optimized = await sharp(input, { failOn: 'none' })
    .rotate()
    .resize({ width: 1200, withoutEnlargement: true })
    .webp({ quality: 80, effort: 4 })
    .toBuffer();
  return { buffer: optimized, mimeType: 'image/webp', ext: '.webp' };
}

/**
 * Validates binary magic-byte signatures for uploaded raster image buffers (JPG, PNG, WebP).
 */
export function hasValidImageBufferSignature(buffer: Buffer, mimeType: string): boolean {
  if (!buffer || buffer.length < 12) return false;
  const normalized = mimeType.toLowerCase() === 'image/jpg' ? 'image/jpeg' : mimeType.toLowerCase();
  if (normalized === 'image/jpeg') {
    return buffer[0] === 0xff && buffer[1] === 0xd8 && buffer[2] === 0xff;
  }
  if (normalized === 'image/png') {
    return (
      buffer[0] === 0x89 &&
      buffer[1] === 0x50 &&
      buffer[2] === 0x4e &&
      buffer[3] === 0x47 &&
      buffer[4] === 0x0d &&
      buffer[5] === 0x0a &&
      buffer[6] === 0x1a &&
      buffer[7] === 0x0a
    );
  }
  if (normalized === 'image/webp') {
    return buffer.subarray(0, 4).toString('ascii') === 'RIFF' && buffer.subarray(8, 12).toString('ascii') === 'WEBP';
  }
  return false;
}

/**
 * Decodes, validates, strips EXIF/GPS metadata, and compresses user avatars to square 512x512 WebP.
 */
export async function optimizeAvatarImageBuffer(
  input: Buffer
): Promise<{ buffer: Buffer; mimeType: 'image/webp'; ext: '.webp' }> {
  const optimized = await sharp(input, { failOn: 'error', limitInputPixels: 25_000_000 })
    .rotate()
    .resize(512, 512, { fit: 'cover', position: 'attention' })
    .webp({ quality: 84, effort: 4 })
    .toBuffer();
  return { buffer: optimized, mimeType: 'image/webp', ext: '.webp' };
}

/**
 * Removes cached thumbnail variants for an old data-URI avatar from .thumbs/ cleanly.
 */
export async function cleanupAvatarDiskCache(userId: number, oldRawAvatar: string | null | undefined): Promise<void> {
  if (!oldRawAvatar || typeof oldRawAvatar !== 'string') return;
  const trimmed = oldRawAvatar.trim();
  if (!trimmed.startsWith('data:image/')) return;
  try {
    const thumbsDir = getThumbsRoot();
    const prefix = `avatar-${userId}-${digestShort(trimmed)}.`;
    const entries = await fs.promises.readdir(thumbsDir);
    for (const entry of entries) {
      if (entry.startsWith(prefix)) {
        const resolved = path.resolve(thumbsDir, path.basename(entry));
        if (resolved.startsWith(thumbsDir + path.sep)) {
          await fs.promises.unlink(resolved).catch(() => {});
        }
      }
    }
  } catch {
    // Non-fatal cleanup
  }
}

/**
 * Enqueues non-blocking background thumbnail generation (480w WebP + AVIF) right after upload
 * so feed thumbnails are ready immediately without delaying the upload HTTP response.
 */
export function enqueueThumbnailGeneration(fileId: number, storageFilename: string, mimeType: string): void {
  if (!mimeType.startsWith('image/') || mimeType === 'image/gif') return;
  const sourcePath = path.resolve(getStorageRoot(), path.basename(storageFilename));
  if (!fs.existsSync(sourcePath)) return;

  enqueueBackgroundJob(`thumb-${fileId}`, async () => {
    const webp = await getOrCreateOptimizedImageVariant({
      sourcePath,
      cacheStem: storageFilename,
      width: 480,
      format: 'webp',
    });
    // Also pre-warm AVIF thumbnail for modern browsers
    await getOrCreateOptimizedImageVariant({
      sourcePath,
      cacheStem: storageFilename,
      width: 480,
      format: 'avif',
    }).catch(() => {});

    await updateContentFileThumbMetadata(fileId, path.basename(webp.filePath));
  });
}

/**
 * Backend-aware metadata-only thumbnail path update (never moves or touches binary files).
 */
export async function updateContentFileThumbMetadata(
  fileId: number,
  thumbFilename: string,
  options?: {
    mongoUpdate?: (id: number, thumb: string) => Promise<boolean>;
  }
): Promise<'mongodb'> {
  const safeName = path.basename(thumbFilename);
  const fn = options?.mongoUpdate ?? ((id, thumb) => updateContentFileThumbPathMongo(id, thumb));
  await fn(fileId, safeName);
  return 'mongodb';
}

// ===== PURE-NODE AWS SIGV4 PRESIGNED OBJECT STORAGE (S3 / CLOUDFLARE R2 / GCS S3-API) =====
export interface ObjectStorageConfig {
  bucket: string;
  endpoint: string;
  region: string;
  accessKeyId: string;
  secretAccessKey: string;
  publicCdnUrl: string;
}

export class ObjectStorageUnavailableError extends Error {
  public readonly httpStatus = 503;
  public readonly code = 'OBJECT_STORAGE_UNAVAILABLE';
  public readonly missingEnvVars: string[];

  constructor(
    message = 'Creator file uploads are temporarily unavailable because persistent object storage is not configured.',
    missingEnvVars: string[] = []
  ) {
    super(message);
    this.name = 'ObjectStorageUnavailableError';
    this.missingEnvVars = missingEnvVars;
  }
}

export function isProductionStorageMode(env: NodeJS.ProcessEnv = process.env): boolean {
  return String(env.NODE_ENV || '').trim().toLowerCase() === 'production';
}

export function isLocalCreatorStorageAllowed(env: NodeJS.ProcessEnv = process.env): boolean {
  return !isProductionStorageMode(env);
}

export function getObjectStorageConfig(
  env: NodeJS.ProcessEnv = process.env
): ObjectStorageConfig | null {
  const bucket = (env.S3_BUCKET || '').trim();
  const endpoint = (env.S3_ENDPOINT || '').trim().replace(/\/+$/, '');
  const accessKeyId = (env.S3_ACCESS_KEY_ID || '').trim();
  const secretAccessKey = (env.S3_SECRET_ACCESS_KEY || '').trim();
  const region = (env.S3_REGION || 'auto').trim();
  const publicCdnUrl = (env.S3_PUBLIC_CDN_URL || '').trim().replace(/\/+$/, '');

  if (!bucket || !endpoint || !accessKeyId || !secretAccessKey) {
    return null;
  }
  return { bucket, endpoint, region, accessKeyId, secretAccessKey, publicCdnUrl };
}

export function getMissingObjectStorageEnvVars(env: NodeJS.ProcessEnv = process.env): string[] {
  const required = ['S3_BUCKET', 'S3_ENDPOINT', 'S3_ACCESS_KEY_ID', 'S3_SECRET_ACCESS_KEY'];
  return required.filter((name) => !(env[name] || '').trim());
}

export function isObjectStorageConfigured(env: NodeJS.ProcessEnv = process.env): boolean {
  return getObjectStorageConfig(env) !== null;
}

export interface CreatorStorageStatus {
  configured: boolean;
  mode: 's3' | 'local' | 'unavailable';
  localFallbackAllowed: boolean;
  uploadsAvailable: boolean;
  missingEnvVars: string[];
  publicCdnConfigured: boolean;
}

export function getCreatorStorageStatus(
  env: NodeJS.ProcessEnv = process.env
): CreatorStorageStatus {
  const cfg = getObjectStorageConfig(env);
  const configured = cfg !== null;
  const localFallbackAllowed = isLocalCreatorStorageAllowed(env);
  const missingEnvVars = configured ? [] : getMissingObjectStorageEnvVars(env);
  const mode: 's3' | 'local' | 'unavailable' = configured
    ? 's3'
    : localFallbackAllowed
      ? 'local'
      : 'unavailable';
  return {
    configured,
    mode,
    localFallbackAllowed,
    uploadsAvailable: configured || localFallbackAllowed,
    missingEnvVars,
    publicCdnConfigured: Boolean(cfg?.publicCdnUrl),
  };
}

/**
 * Prevents production creator uploads from silently falling back to ephemeral local disk.
 * Development and staging continue to allow local/chunked disk uploads.
 */
export function assertProductionCreatorStorageReady(
  env: NodeJS.ProcessEnv = process.env
): CreatorStorageStatus {
  const status = getCreatorStorageStatus(env);
  if (!status.uploadsAvailable) {
    throw new ObjectStorageUnavailableError(
      'Creator file uploads are temporarily unavailable because persistent object storage (S3/R2) is not configured for production.',
      status.missingEnvVars
    );
  }
  return status;
}

function hmacSha256(key: Buffer | string, data: string): Buffer {
  return crypto.createHmac('sha256', key).update(data, 'utf8').digest();
}

function sha256Hex(data: string): string {
  return crypto.createHash('sha256').update(data, 'utf8').digest('hex');
}

function awsEncodeUriComponent(value: string): string {
  return encodeURIComponent(value).replace(/[!'()*]/g, (c) =>
    `%${c.charCodeAt(0).toString(16).toUpperCase()}`
  );
}

function encodeS3Path(key: string): string {
  return key
    .split('/')
    .map((seg) => awsEncodeUriComponent(seg))
    .join('/');
}

/**
 * Generates an AWS Signature Version 4 presigned URL (PUT, GET, HEAD, DELETE)
 * compatible with Tigris Object Storage, AWS S3, Cloudflare R2, Backblaze B2, and GCS XML API.
 */
export function createPresignedObjectUrl(params: {
  method: 'PUT' | 'GET' | 'HEAD' | 'DELETE';
  objectKey: string;
  contentType?: string;
  responseContentDisposition?: string;
  responseContentType?: string;
  expiresInSeconds?: number;
}): { url: string; publicUrl: string | null; expiresAt: string } | null {
  const cfg = getObjectStorageConfig();
  if (!cfg) return null;

  const expires = Math.max(60, Math.min(3600, params.expiresInSeconds || 900));
  const now = new Date();
  const amzDate = now.toISOString().replace(/[:-]|\.\d{3}/g, '');
  const dateStamp = amzDate.slice(0, 8);
  const credentialScope = `${dateStamp}/${cfg.region}/s3/aws4_request`;

  const baseUrl = new URL(cfg.endpoint);
  const canonicalUri = `/${awsEncodeUriComponent(cfg.bucket)}/${encodeS3Path(params.objectKey)}`;

  const signedHeaders = params.method === 'PUT' && params.contentType ? 'content-type;host' : 'host';
  const queryParams: Array<[string, string]> = [
    ['X-Amz-Algorithm', 'AWS4-HMAC-SHA256'],
    ['X-Amz-Credential', `${cfg.accessKeyId}/${credentialScope}`],
    ['X-Amz-Date', amzDate],
    ['X-Amz-Expires', String(expires)],
    ['X-Amz-SignedHeaders', signedHeaders],
  ];
  if (params.method === 'GET' && params.responseContentDisposition) {
    queryParams.push(['response-content-disposition', params.responseContentDisposition]);
  }
  if (params.method === 'GET' && params.responseContentType) {
    queryParams.push(['response-content-type', params.responseContentType]);
  }

  const encodedParams = queryParams
    .map(([k, v]): [string, string] => [awsEncodeUriComponent(k), awsEncodeUriComponent(v)])
    .sort((a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : a[1] < b[1] ? -1 : a[1] > b[1] ? 1 : 0));

  const canonicalQuery = encodedParams.map(([k, v]) => `${k}=${v}`).join('&');

  const canonicalHeaders =
    params.method === 'PUT' && params.contentType
      ? `content-type:${params.contentType}\nhost:${baseUrl.host}\n`
      : `host:${baseUrl.host}\n`;

  const canonicalRequest = [
    params.method,
    canonicalUri,
    canonicalQuery,
    canonicalHeaders,
    signedHeaders,
    'UNSIGNED-PAYLOAD',
  ].join('\n');

  const stringToSign = [
    'AWS4-HMAC-SHA256',
    amzDate,
    credentialScope,
    sha256Hex(canonicalRequest),
  ].join('\n');

  const kDate = hmacSha256(`AWS4${cfg.secretAccessKey}`, dateStamp);
  const kRegion = hmacSha256(kDate, cfg.region);
  const kService = hmacSha256(kRegion, 's3');
  const kSigning = hmacSha256(kService, 'aws4_request');
  const signature = crypto.createHmac('sha256', kSigning).update(stringToSign, 'utf8').digest('hex');

  const finalUrl = `${cfg.endpoint}${canonicalUri}?${canonicalQuery}&X-Amz-Signature=${signature}`;
  const publicUrl = cfg.publicCdnUrl ? `${cfg.publicCdnUrl}/${encodeS3Path(params.objectKey)}` : null;

  return {
    url: finalUrl,
    publicUrl,
    expiresAt: new Date(now.getTime() + expires * 1000).toISOString(),
  };
}

/**
 * Verifies an uploaded object exists in S3/Tigris storage and returns its size & content type.
 */
export async function headObjectInStorage(objectKey: string): Promise<{
  configured: boolean;
  exists: boolean;
  status: number;
  contentLength: number | null;
  contentType: string | null;
}> {
  const signed = createPresignedObjectUrl({
    method: 'HEAD',
    objectKey,
    expiresInSeconds: 60,
  });
  if (!signed) {
    return { configured: false, exists: false, status: 0, contentLength: null, contentType: null };
  }

  try {
    const resp = await fetch(signed.url, {
      method: 'HEAD',
      signal: AbortSignal.timeout(10_000),
    });
    if (!resp.ok) {
      return { configured: true, exists: false, status: resp.status, contentLength: null, contentType: null };
    }
    const rawLen = resp.headers.get('content-length');
    const parsedLen = rawLen !== null ? Number(rawLen) : NaN;
    return {
      configured: true,
      exists: true,
      status: resp.status,
      contentLength: Number.isFinite(parsedLen) && parsedLen >= 0 ? parsedLen : null,
      contentType: resp.headers.get('content-type'),
    };
  } catch {
    return { configured: true, exists: false, status: 0, contentLength: null, contentType: null };
  }
}

/**
 * Reads only the leading header bytes of an S3/Tigris object using an HTTP Range request
 * so image magic-byte signatures can be verified without buffering large files into RAM.
 */
export async function readObjectHeaderBytesFromStorage(
  objectKey: string,
  maxBytes = 32
): Promise<{ ok: boolean; status: number; buffer: Buffer | null }> {
  const signed = createPresignedObjectUrl({
    method: 'GET',
    objectKey,
    expiresInSeconds: 60,
  });
  if (!signed) {
    return { ok: false, status: 0, buffer: null };
  }
  const endByte = Math.max(11, Math.min(255, Math.floor(maxBytes) - 1));
  try {
    const resp = await fetch(signed.url, {
      method: 'GET',
      headers: { Range: `bytes=0-${endByte}` },
      signal: AbortSignal.timeout(10_000),
    });
    if (resp.status !== 200 && resp.status !== 206) {
      return { ok: false, status: resp.status, buffer: null };
    }
    const reader = resp.body?.getReader();
    if (!reader) {
      const ab = await resp.arrayBuffer();
      return { ok: true, status: resp.status, buffer: Buffer.from(ab.slice(0, endByte + 1)) };
    }
    const chunks: Uint8Array[] = [];
    let collected = 0;
    const needed = endByte + 1;
    while (collected < needed) {
      const { done, value } = await reader.read();
      if (done || !value) break;
      chunks.push(value);
      collected += value.byteLength;
    }
    await reader.cancel().catch(() => {});
    const merged = Buffer.concat(chunks.map((c) => Buffer.from(c)), collected);
    return { ok: true, status: resp.status, buffer: merged.subarray(0, needed) };
  } catch {
    return { ok: false, status: 0, buffer: null };
  }
}

/**
 * Safely deletes an object from S3/Tigris storage.
 * Treats 200/202/204 and 404 (already removed) as cleaned up.
 */
export async function deleteObjectFromStorage(objectKey: string): Promise<{
  deleted: boolean;
  notFound?: boolean;
  status: number;
  error?: string;
}> {
  const signed = createPresignedObjectUrl({
    method: 'DELETE',
    objectKey,
    expiresInSeconds: 60,
  });
  if (!signed) {
    return { deleted: false, status: 0, error: 'Object storage is not configured.' };
  }

  try {
    const resp = await fetch(signed.url, {
      method: 'DELETE',
      signal: AbortSignal.timeout(12_000),
    });
    if (resp.status === 200 || resp.status === 202 || resp.status === 204 || resp.status === 404) {
      return { deleted: true, notFound: resp.status === 404, status: resp.status };
    }
    const errText = await resp.text().catch(() => '');
    return {
      deleted: false,
      status: resp.status,
      error: errText.slice(0, 200) || `Object deletion failed (${resp.status})`,
    };
  } catch (err) {
    return {
      deleted: false,
      status: 0,
      error: err instanceof Error ? err.message : 'Object storage request failed',
    };
  }
}

/**
 * Uploads an in-memory buffer to S3/Tigris via a server-signed PUT URL and verifies via HEAD.
 */
export async function putObjectBufferToStorage(
  objectKey: string,
  body: Buffer,
  contentType: string
): Promise<{ uploaded: boolean; status: number; error?: string }> {
  const signed = createPresignedObjectUrl({
    method: 'PUT',
    objectKey,
    contentType,
    expiresInSeconds: 120,
  });
  if (!signed) {
    return { uploaded: false, status: 0, error: 'Object storage is not configured.' };
  }

  try {
    const putResp = await fetch(signed.url, {
      method: 'PUT',
      headers: { 'Content-Type': contentType },
      body: new Uint8Array(body),
      signal: AbortSignal.timeout(15_000),
    });
    if (!putResp.ok) {
      const errText = await putResp.text().catch(() => '');
      return {
        uploaded: false,
        status: putResp.status,
        error: errText.slice(0, 200) || `Object upload failed (${putResp.status})`,
      };
    }
    const head = await headObjectInStorage(objectKey);
    if (!head.exists) {
      await deleteObjectFromStorage(objectKey).catch(() => {});
      return { uploaded: false, status: head.status, error: 'Uploaded object verification failed.' };
    }
    return { uploaded: true, status: putResp.status };
  } catch (err) {
    await deleteObjectFromStorage(objectKey).catch(() => {});
    return {
      uploaded: false,
      status: 0,
      error: err instanceof Error ? err.message : 'Object storage upload failed',
    };
  }
}
