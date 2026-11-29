import { constants } from 'node:fs';
import { open, stat } from 'node:fs/promises';
import { performance } from 'node:perf_hooks';
import sharp from 'sharp';
import { identify, openFile } from './disk.js';
import { avatarOutputBytes, avatarPixels, filesystemCode, StorageError, unavailable } from './protocol.js';
import type { AvatarRequest, Fingerprint, ImageType } from './protocol.js';

const formats: Record<ImageType, string> = {
  'image/jpeg': 'jpeg',
  'image/png': 'png',
  'image/webp': 'webp',
};

sharp.block({ operation: ['VipsForeignLoad'] });
sharp.unblock({ operation: ['VipsForeignLoadJpegFile', 'VipsForeignLoadPngFile', 'VipsForeignLoadWebpFile'] });
sharp.concurrency(1);
sharp.cache(false);

function invalidAvatar(): StorageError {
  return new StorageError(422, 'invalid_avatar');
}

// libvips builds can expose only the default PNG frame in metadata.
async function rejectAnimatedPng(path: string, signal: AbortSignal): Promise<void> {
  const file = await openFile(path);
  try {
    const { size } = await file.stat();
    const header = Buffer.alloc(8);
    let position = 8;
    while (position + 12 <= size) {
      signal.throwIfAborted();
      const { bytesRead } = await file.read(header, 0, header.length, position);
      if (bytesRead !== header.length) throw invalidAvatar();
      const type = header.toString('ascii', 4);
      const length = header.readUInt32BE(0);
      position += length + 12;
      if (position > size || type === 'acTL' || type === 'fcTL' || type === 'fdAT') throw invalidAvatar();
      if (type === 'IEND') {
        if (length === 0 && position === size) return;
        throw invalidAvatar();
      }
    }
    throw invalidAvatar();
  } finally {
    await file.close();
  }
}

export async function prepareAvatar(
  source: string, output: string, request: AvatarRequest, canceled: AbortSignal,
): Promise<Fingerprint> {
  const deadline = performance.now() + 10_000;
  const signal = AbortSignal.any([canceled, AbortSignal.timeout(10_000)]);
  const checkBudget = () => {
    signal.throwIfAborted();
    if (performance.now() >= deadline) throw unavailable();
  };
  const { crop } = request;
  try {
    checkBudget();
    if (request.mediaType === 'image/png') await rejectAnimatedPng(source, signal);
    const image = sharp(source, { limitInputPixels: avatarPixels, failOn: 'warning', pages: 1 });
    const metadata = await image.metadata();
    checkBudget();
    if (metadata.format !== formats[request.mediaType] || (metadata.pages ?? 1) !== 1) throw invalidAvatar();
    const { width, height } = metadata.autoOrient;
    if (width !== crop.imageWidth || height !== crop.imageHeight ||
        width * height > avatarPixels || crop.x + crop.size > width || crop.y + crop.size > height) {
      throw new StorageError(422, 'invalid_avatar_crop');
    }
    // Await the native operation even after cancellation before removing its files.
    const result = await image.autoOrient()
      .extract({ left: crop.x, top: crop.y, width: crop.size, height: crop.size })
      .resize(512, 512)
      .webp()
      .timeout({ seconds: Math.max(1, Math.ceil((deadline - performance.now()) / 1000)) })
      .toFile(output);
    checkBudget();
    const size = (await stat(output)).size;
    if (result.format !== 'webp' || result.width !== 512 || result.height !== 512 ||
        size < 1 || size > avatarOutputBytes) throw invalidAvatar();
    const file = await open(output, constants.O_RDWR | constants.O_NOFOLLOW);
    try {
      await file.sync();
    } finally {
      await file.close();
    }
    const fingerprint = await identify(output, signal);
    checkBudget();
    return fingerprint;
  } catch (error) {
    if (error instanceof StorageError) throw error;
    if (signal.aborted || filesystemCode(error) ||
        (error instanceof Error && /no space left|permission denied|input\/output error|write error|timeout/i.test(error.message))) {
      throw unavailable();
    }
    throw invalidAvatar();
  }
}
