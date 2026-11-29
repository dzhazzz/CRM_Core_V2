import { createHash, randomUUID } from 'node:crypto';
import type { IncomingMessage } from 'node:http';
import { mkdir, open, rename } from 'node:fs/promises';
import type { FileHandle } from 'node:fs/promises';
import { join } from 'node:path';
import { performance } from 'node:perf_hooks';
import { Transform } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { prepareAvatar } from './avatar.js';
import {
  deleteObject, identify, markActivity, matches, objectPath, openFile, optionalStat,
  prepareObjectDirectory, removeTemporary, stagingEntries, syncPublication, temporaryPath,
} from './disk.js';
import {
  avatarOutputBytes, bufferSize, busy, filesystemCode, inputStream, StorageError,
  transferTimeouts, unavailable, uploadLimits, uuidPattern,
} from './protocol.js';
import type { AvatarRequest, FileKind, Fingerprint } from './protocol.js';

const staleAfter = 24 * 60 * 60_000;
const sweepInterval = 5 * 60_000;
const emptyReservationLifetime = 65_000;
const maxAttempts = 64;

type Attempt = {
  readonly id: string;
  readonly directory: string;
  readonly abort: AbortController;
  touched: number;
  ownsDirectory: boolean;
  closed: boolean;
  moved: boolean;
  kind?: FileKind;
  source?: Fingerprint;
  prepared?: Fingerprint;
  running?: Promise<void>;
  closing?: Promise<boolean>;
};

type Reader = { abort: AbortController; done: Promise<void> };
type ObjectAccess = { exclusive: boolean; readers: Set<Reader> };

function expired(): StorageError {
  return new StorageError(410, 'upload_expired');
}

function conflict(code = 'file_conflict'): StorageError {
  return new StorageError(409, code);
}

function flag(signal: AbortSignal): void {
  if (signal.aborted) throw unavailable();
}

export class FileStorage {
  readonly epoch = randomUUID();
  private readonly attempts = new Map<string, Attempt>();
  private readonly objects = new Map<string, ObjectAccess>();
  private readonly sweeping = new Set<string>();
  private sweep?: Promise<void>;
  private timer?: NodeJS.Timeout;
  private uploads = 0;
  private downloads = 0;
  private transforming = false;
  private stopping = false;

  get ready(): boolean {
    return !this.stopping;
  }

  async startCleanup(): Promise<void> {
    await this.runSweep();
    this.timer = setInterval(() => { void this.runSweep(); }, sweepInterval);
    this.timer.unref();
  }

  reserve(): { id: string; epoch: string } {
    if (this.stopping) throw unavailable();
    this.expireReservations();
    if (this.attempts.size >= maxAttempts) throw busy();
    let id = randomUUID();
    while (this.attempts.has(id) || this.sweeping.has(id)) id = randomUUID();
    this.attempts.set(id, {
      id, directory: temporaryPath(id), abort: new AbortController(),
      touched: performance.now(), ownsDirectory: false, closed: false, moved: false,
    });
    return { id, epoch: this.epoch };
  }

  async receive(
    id: string, epoch: string | undefined, kind: FileKind,
    request: IncomingMessage, disconnected: AbortSignal,
  ): Promise<Fingerprint> {
    const attempt = this.getAttempt(id, epoch);
    if (this.uploads >= 2) throw busy();
    if (attempt.kind !== undefined) throw conflict();
    const running = this.runAttempt(attempt, async () => {
      attempt.kind = kind;
      try {
        await mkdir(attempt.directory, { mode: 0o700 });
        attempt.ownsDirectory = true;
        const result = await this.writeSource(attempt, kind, request, disconnected);
        attempt.source = result;
        return result;
      } catch (error) {
        await this.discardFailedAttempt(attempt);
        throw error;
      }
    });
    this.uploads++;
    try {
      return await running;
    } finally {
      this.uploads--;
    }
  }

  private async writeSource(
    attempt: Attempt, kind: FileKind, request: IncomingMessage, disconnected: AbortSignal,
  ): Promise<Fingerprint> {
    const idle = new AbortController();
    const signal = AbortSignal.any([
      disconnected, attempt.abort.signal, idle.signal, AbortSignal.timeout(transferTimeouts[kind]),
    ]);
    flag(signal);
    const file = await open(join(attempt.directory, 'source'), 'wx', 0o600);
    const input = inputStream(request);
    const hash = createHash('sha256');
    let sizeBytes = 0;
    let heartbeat = performance.now();
    const timer = setTimeout(() => idle.abort(), 15_000).unref();
    const meter = new Transform({
      highWaterMark: bufferSize,
      transform: (chunk: Buffer, _encoding, callback) => {
        sizeBytes += chunk.length;
        if (sizeBytes > uploadLimits[kind]) {
          callback(new StorageError(413, 'payload_too_large'));
          return;
        }
        timer.refresh();
        hash.update(chunk);
        if (performance.now() - heartbeat >= 15_000) {
          heartbeat = performance.now();
          void markActivity(attempt.directory).then(() => callback(null, chunk), callback);
          return;
        }
        callback(null, chunk);
      },
    });
    try {
      await pipeline(input.stream, meter, file.createWriteStream({ flush: true, highWaterMark: bufferSize }), { signal });
    } finally {
      clearTimeout(timer);
      input.close();
      await file.close();
    }
    flag(signal);
    if (kind === 'avatar' && sizeBytes === 0) throw new StorageError(422, 'invalid_avatar');
    await markActivity(attempt.directory);
    flag(signal);
    return { sizeBytes, sha256: hash.digest('hex') };
  }

  async probe(id: string, epoch: string | undefined, offset: number, length: number, signal: AbortSignal) {
    const attempt = this.getAttempt(id, epoch);
    if (this.downloads >= 4) throw busy();
    const running = this.runAttempt(attempt, async () => {
      const source = attempt.source;
      if (!source || attempt.moved) throw conflict('source_not_available');
      if (offset + length > source.sizeBytes) throw new StorageError(416, 'range_not_satisfiable');
      const file = await openFile(join(attempt.directory, 'source'));
      const bytes = Buffer.alloc(length);
      try {
        if ((await file.stat()).size !== source.sizeBytes) throw unavailable();
        let read = 0;
        while (read < length) {
          flag(signal);
          flag(attempt.abort.signal);
          const { bytesRead } = await file.read(bytes, read, length - read, offset + read);
          if (bytesRead === 0) throw unavailable();
          read += bytesRead;
        }
      } finally {
        await file.close();
      }
      await markActivity(attempt.directory);
      flag(signal);
      flag(attempt.abort.signal);
      return { bytes, source };
    });
    this.downloads++;
    try {
      return await running;
    } finally {
      this.downloads--;
    }
  }

  async prepare(id: string, epoch: string | undefined, input: AvatarRequest, disconnected: AbortSignal) {
    const attempt = this.getAttempt(id, epoch);
    if (this.transforming) throw busy();
    const running = this.runAttempt(attempt, async () => {
      if (attempt.kind !== 'avatar' || attempt.source?.sha256 !== input.sourceSha256 ||
          attempt.prepared || attempt.moved) throw conflict('source_mismatch');
      const signal = AbortSignal.any([attempt.abort.signal, disconnected]);
      try {
        const result = await prepareAvatar(
          join(attempt.directory, 'source'), join(attempt.directory, 'prepared'), input, signal,
        );
        await markActivity(attempt.directory);
        flag(signal);
        attempt.prepared = result;
        return result;
      } catch (error) {
        await this.discardFailedAttempt(attempt);
        throw error;
      }
    });
    this.transforming = true;
    try {
      return await running;
    } finally {
      this.transforming = false;
    }
  }

  async publish(id: string, epoch: string | undefined, expected: Fingerprint, requestSignal: AbortSignal): Promise<void> {
    const attempt = this.getAttempt(id, epoch);
    await this.runAttempt(attempt, async () => {
      const kind = attempt.kind;
      const expectedSource = kind === 'avatar' ? attempt.prepared : attempt.source;
      if (!kind || !expectedSource) throw conflict('source_not_available');
      if (expected.sizeBytes > (kind === 'avatar' ? avatarOutputBytes : uploadLimits[kind])) {
        throw new StorageError(413, 'payload_too_large');
      }
      if (!matches(expectedSource, expected)) throw conflict('source_mismatch');
      const signal = AbortSignal.any([requestSignal, attempt.abort.signal]);
      const path = objectPath(id);
      try {
        await this.exclusiveObject(id, async () => {
          flag(signal);
          await prepareObjectDirectory(path, !attempt.moved);
          if (attempt.moved) {
            if (!await optionalStat(path) || !matches(await identify(path, signal), expected)) {
              throw conflict('published_object_mismatch');
            }
          } else {
            if (await optionalStat(path)) throw conflict();
            const staged = join(attempt.directory, kind === 'avatar' ? 'prepared' : 'source');
            if (!matches(await identify(staged, signal), expected)) throw conflict('source_mismatch');
            const file = await openFile(staged);
            try {
              await file.sync();
            } finally {
              await file.close();
            }
            flag(signal);
            await rename(staged, path);
            attempt.moved = true;
          }
          await syncPublication(path, attempt.directory);
          await removeTemporary(attempt.directory);
          attempt.ownsDirectory = false;
          flag(signal);
        });
      } catch (error) {
        if (!attempt.moved && !(error instanceof StorageError && error.code === 'object_busy')) {
          await this.discardFailedAttempt(attempt);
        }
        throw error;
      }
    });
  }

  async cancel(id: string, epoch: string | undefined): Promise<boolean> {
    if (epoch !== this.epoch) throw expired();
    const attempt = this.attempts.get(id);
    if (!attempt) throw expired();
    return this.closeAttempt(attempt);
  }

  async readObject(
    id: string, disconnected: AbortSignal,
    consume: (file: FileHandle, size: number, signal: AbortSignal) => Promise<void>,
  ): Promise<void> {
    if (this.downloads >= 4) throw busy();
    const access = this.objectAccess(id);
    if (access.exclusive) throw conflict('object_busy');
    const abort = new AbortController();
    const done = Promise.withResolvers<void>();
    const reader = { abort, done: done.promise };
    access.readers.add(reader);
    this.downloads++;
    const signal = AbortSignal.any([abort.signal, disconnected, AbortSignal.timeout(300_000)]);
    try {
      const path = objectPath(id);
      if (!await prepareObjectDirectory(path, false)) throw new StorageError(404, 'object_not_found');
      const file = await openFile(path);
      try {
        flag(signal);
        await consume(file, (await file.stat()).size, signal);
      } finally {
        await file.close();
      }
    } catch (error) {
      if (filesystemCode(error) === 'ENOENT') throw new StorageError(404, 'object_not_found');
      throw error;
    } finally {
      done.resolve();
      access.readers.delete(reader);
      this.releaseObject(id, access);
      this.downloads--;
    }
  }

  async removeObject(id: string, expectedSha256: string, signal: AbortSignal): Promise<void> {
    await this.exclusiveObject(id, async access => {
      const path = objectPath(id);
      if (!await prepareObjectDirectory(path, false)) return;
      if (await optionalStat(path)) {
        if ((await identify(path, signal)).sha256 !== expectedSha256) throw conflict('object_digest_mismatch');
        for (const reader of access.readers) reader.abort.abort();
        await Promise.all([...access.readers].map(reader => reader.done));
      }
      flag(signal);
      await deleteObject(path);
    });
  }

  async stop(): Promise<void> {
    this.stopping = true;
    clearInterval(this.timer);
    const closing = [...this.attempts.values()].map(attempt => this.closeAttempt(attempt));
    for (const access of this.objects.values()) {
      for (const reader of access.readers) reader.abort.abort();
    }
    await Promise.allSettled([...closing, this.sweep]);
  }

  private getAttempt(id: string, epoch: string | undefined): Attempt {
    if (this.stopping) throw unavailable();
    this.expireReservations();
    const attempt = this.attempts.get(id);
    if (epoch !== this.epoch || !attempt || attempt.closed) throw expired();
    return attempt;
  }

  private runAttempt<T>(attempt: Attempt, work: () => Promise<T>): Promise<T> {
    if (attempt.running) throw conflict('upload_busy');
    const result = Promise.resolve().then(() => {
      if (attempt.closed) throw expired();
      return work();
    }).finally(() => {
      attempt.running = undefined;
      attempt.touched = performance.now();
    });
    attempt.running = result.then(() => {}, () => {});
    return result;
  }

  private closeAttempt(attempt: Attempt): Promise<boolean> {
    if (attempt.closing) return attempt.closing;
    attempt.closed = true;
    attempt.abort.abort();
    attempt.closing = (async () => {
      try {
        await attempt.running;
        if (attempt.ownsDirectory) await removeTemporary(attempt.directory);
        return attempt.moved;
      } finally {
        this.attempts.delete(attempt.id);
      }
    })();
    return attempt.closing;
  }

  private async discardFailedAttempt(attempt: Attempt): Promise<void> {
    if (attempt.closing) return;
    attempt.closed = true;
    attempt.abort.abort();
    try {
      if (attempt.ownsDirectory) await removeTemporary(attempt.directory);
    } finally {
      this.attempts.delete(attempt.id);
    }
  }

  private expireReservations(): void {
    const now = performance.now();
    for (const [id, attempt] of this.attempts) {
      const lifetime = attempt.ownsDirectory ? staleAfter : emptyReservationLifetime;
      if (!attempt.closed && !attempt.running && now - attempt.touched >= lifetime) {
        attempt.closed = true;
        this.attempts.delete(id);
      }
    }
  }

  private runSweep(): Promise<void> {
    if (this.sweep) return this.sweep;
    this.sweep = this.sweepTemporary().catch(() => {
      process.stderr.write('file_storage_temporary_cleanup_failed\n');
    }).finally(() => { this.sweep = undefined; });
    return this.sweep;
  }

  private async sweepTemporary(): Promise<void> {
    this.expireReservations();
    const directory = await stagingEntries();
    for await (const entry of directory) {
      if (this.stopping) break;
      if (!entry.isDirectory() || !uuidPattern.test(entry.name) || this.attempts.has(entry.name)) continue;
      this.sweeping.add(entry.name);
      try {
        const path = temporaryPath(entry.name);
        const stat = await optionalStat(path);
        if (stat?.isDirectory() && Date.now() - stat.mtimeMs >= staleAfter) {
          await removeTemporary(path);
        }
      } catch {
        process.stderr.write('file_storage_temporary_cleanup_failed\n');
      } finally {
        this.sweeping.delete(entry.name);
      }
    }
  }

  private objectAccess(id: string): ObjectAccess {
    let access = this.objects.get(id);
    if (!access) {
      access = { exclusive: false, readers: new Set() };
      this.objects.set(id, access);
    }
    return access;
  }

  private releaseObject(id: string, access: ObjectAccess): void {
    if (!access.exclusive && !access.readers.size) this.objects.delete(id);
  }

  private async exclusiveObject(id: string, work: (access: ObjectAccess) => Promise<void>): Promise<void> {
    const access = this.objectAccess(id);
    if (access.exclusive) throw conflict('object_busy');
    access.exclusive = true;
    try {
      await work(access);
    } finally {
      access.exclusive = false;
      this.releaseObject(id, access);
    }
  }
}
