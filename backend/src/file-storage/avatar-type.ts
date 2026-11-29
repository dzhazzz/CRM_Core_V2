import { fileLimits, FileStorageError } from './file-storage.client.js';
import type { AvatarType, FileFingerprint, FileStorageClient, UploadAttempt } from './file-storage.client.js';

const pngSignature = Buffer.from('89504e470d0a1a0a', 'hex');
const pngEnd = Buffer.from('0000000049454e44ae426082', 'hex');

export async function checkAvatarType(
  client: Pick<FileStorageClient, 'readRange'>, attempt: UploadAttempt, file: FileFingerprint, signal?: AbortSignal,
): Promise<AvatarType> {
  const size = file.sizeBytes;
  if (size < 4 || size > fileLimits.avatar || !Number.isSafeInteger(size)) throw new FileStorageError('invalid_avatar');
  const head = await client.readRange(attempt, file, 0, Math.min(size, 33), signal);

  if (head[0] === 0xff && head[1] === 0xd8) {
    const end = await client.readRange(attempt, file, size - 2, 2, signal);
    if (end[0] === 0xff && end[1] === 0xd9) return 'image/jpeg';
  } else if (size >= 45 && head.subarray(0, 8).equals(pngSignature) &&
      head.readUInt32BE(8) === 13 && head.toString('latin1', 12, 16) === 'IHDR') {
    const end = await client.readRange(attempt, file, size - pngEnd.length, pngEnd.length, signal);
    if (end.equals(pngEnd)) return 'image/png';
  } else if (size >= 20 && head.toString('latin1', 0, 4) === 'RIFF' &&
      head.toString('latin1', 8, 12) === 'WEBP' && head.readUInt32LE(4) + 8 === size) {
    return 'image/webp';
  }
  throw new FileStorageError('invalid_avatar');
}
