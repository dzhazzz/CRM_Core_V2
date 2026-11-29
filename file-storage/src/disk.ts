import { createHash, randomUUID } from 'node:crypto';
import { constants } from 'node:fs';
import { lstat, mkdir, open, opendir, rm, unlink, utimes } from 'node:fs/promises';
import type { FileHandle } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { bufferSize, filesystemCode, unavailable, volumePath } from './protocol.js';
import type { Fingerprint } from './protocol.js';

export const temporaryRoot = join(volumePath, 'tmp');
export const objectsRoot = join(volumePath, 'objects');

export function temporaryPath(id: string): string {
  return join(temporaryRoot, id);
}

export function objectPath(id: string): string {
  return join(objectsRoot, id.slice(0, 2), id.slice(2, 4), id);
}

export async function optionalStat(path: string) {
  try {
    return await lstat(path);
  } catch (error) {
    if (filesystemCode(error) !== 'ENOENT') throw error;
    return undefined;
  }
}

export async function trustedDirectory(path: string): Promise<void> {
  const stat = await lstat(path);
  if (!stat.isDirectory() || stat.uid !== 10501 || stat.gid !== 10501 || (stat.mode & 0o7777) !== 0o700) {
    throw unavailable();
  }
}

export async function syncDirectory(path: string): Promise<void> {
  const directory = await open(path, constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW);
  try {
    await directory.sync();
  } finally {
    await directory.close();
  }
}

export async function initializeDisk(): Promise<void> {
  if (process.getuid?.() !== 10501 || process.getgid?.() !== 10501) throw unavailable();
  const root = await lstat(volumePath);
  if (!root.isDirectory()) throw unavailable();
  for (const directory of [temporaryRoot, objectsRoot]) {
    await trustedDirectory(directory);
    if ((await lstat(directory)).dev !== root.dev) throw unavailable();
  }
  const probePath = join(temporaryRoot, randomUUID());
  await mkdir(probePath, { mode: 0o700 });
  try {
    const probe = await open(join(probePath, 'probe'), 'wx', 0o600);
    try {
      await probe.writeFile('1');
      await probe.sync();
    } finally {
      await probe.close();
    }
    await syncDirectory(probePath);
  } finally {
    await removeTemporary(probePath);
  }
}

export async function markActivity(path: string): Promise<void> {
  const now = new Date();
  await utimes(path, now, now);
  await syncDirectory(path);
}

export async function removeTemporary(path: string): Promise<void> {
  if (!await optionalStat(path)) return;
  await trustedDirectory(path);
  await rm(path, { recursive: true });
  await syncDirectory(temporaryRoot);
}

export async function prepareObjectDirectory(path: string, create: boolean): Promise<boolean> {
  const shard = dirname(dirname(path));
  const leaf = dirname(path);
  for (const dir of [shard, leaf]) {
    if (!await optionalStat(dir)) {
      if (!create) return false;
      try {
        await mkdir(dir, { mode: 0o700 });
      } catch (error) {
        if (filesystemCode(error) !== 'EEXIST') throw error;
      }
    }
    await trustedDirectory(dir);
  }
  return true;
}

export async function openFile(path: string): Promise<FileHandle> {
  const file = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const stat = await file.stat();
    if (!stat.isFile() || stat.uid !== 10501 || stat.gid !== 10501 || stat.nlink !== 1) {
      throw unavailable();
    }
    return file;
  } catch (error) {
    await file.close();
    throw error;
  }
}

export async function identify(path: string, signal: AbortSignal): Promise<Fingerprint> {
  signal.throwIfAborted();
  const file = await openFile(path);
  const hash = createHash('sha256');
  let position = 0;
  const buffer = Buffer.alloc(bufferSize);
  try {
    while (true) {
      signal.throwIfAborted();
      const { bytesRead } = await file.read(buffer, 0, buffer.length, position);
      if (bytesRead === 0) break;
      hash.update(buffer.subarray(0, bytesRead));
      position += bytesRead;
    }
    signal.throwIfAborted();
    return { sizeBytes: position, sha256: hash.digest('hex') };
  } finally {
    await file.close();
  }
}

export function matches(left: Fingerprint, right: Fingerprint): boolean {
  return left.sizeBytes === right.sizeBytes && left.sha256 === right.sha256;
}

export async function syncPublication(path: string, staging: string): Promise<void> {
  if (await optionalStat(staging)) await syncDirectory(staging);
  const leaf = dirname(path);
  await syncDirectory(leaf);
  await syncDirectory(dirname(leaf));
  await syncDirectory(objectsRoot);
}

export async function deleteObject(path: string): Promise<void> {
  try {
    await unlink(path);
  } catch (error) {
    if (filesystemCode(error) !== 'ENOENT') throw error;
  }
  await syncDirectory(dirname(path));
}

export function stagingEntries() {
  return opendir(temporaryRoot);
}
