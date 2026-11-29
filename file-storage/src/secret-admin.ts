import { randomBytes } from 'node:crypto';
import * as fs from 'node:fs';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { decodeToken, filesystemCode, secretPath } from './protocol.js';

const uid = 0;
const gid = 10501;
const mode = 0o440;
const tokenLength = 43;
const volumePath = '/secret-volume';
const tokenName = secretPath.slice(secretPath.lastIndexOf('/') + 1);
const { O_DIRECTORY, O_NOFOLLOW, O_NONBLOCK, O_RDONLY } = fs.constants;

type Operation = 'prepare' | 'rotate';
type Filesystem = Pick<typeof fs,
  'lstatSync' | 'fstatSync' | 'mkdirSync' | 'rmdirSync' | 'openSync' | 'closeSync' |
  'readSync' | 'writeFileSync' | 'fchmodSync' | 'fsyncSync' | 'linkSync' | 'renameSync' | 'unlinkSync'>;

class Refusal extends Error {
  constructor(readonly code: string) {
    super(code);
  }
}

function statIfPresent(files: Filesystem, path: string): fs.Stats | undefined {
  try {
    return files.lstatSync(path);
  } catch (error) {
    if (filesystemCode(error) !== 'ENOENT') throw error;
    return undefined;
  }
}

function sameObject(first: fs.Stats, second: fs.Stats): boolean {
  return first.dev === second.dev && first.ino === second.ino;
}

function validTokenFile(stat: fs.Stats): boolean {
  return stat.isFile() && stat.nlink === 1 && stat.uid === uid && stat.gid === gid &&
    (stat.mode & 0o7777) === mode && stat.size === tokenLength;
}

function readExisting(files: Filesystem, target: string, current: fs.Stats): void {
  if (!validTokenFile(current)) throw new Refusal('secret_invalid');
  const fd = files.openSync(target, O_RDONLY | O_NOFOLLOW | O_NONBLOCK);
  try {
    const opened = files.fstatSync(fd);
    if (!sameObject(current, opened) || !validTokenFile(opened)) throw new Refusal('secret_invalid');
    const bytes = Buffer.alloc(tokenLength + 1);
    let offset = 0;
    while (offset < tokenLength) {
      const read = files.readSync(fd, bytes, offset, tokenLength - offset, offset);
      if (read === 0) throw new Refusal('secret_invalid');
      offset += read;
    }
    if (files.readSync(fd, bytes, tokenLength, 1, tokenLength) !== 0 ||
        !decodeToken(bytes.toString('latin1', 0, tokenLength))) throw new Refusal('secret_invalid');
  } finally {
    files.closeSync(fd);
  }
}

function removeOwned(files: Filesystem, path: string, owned: fs.Stats, remove: (path: string) => void): void {
  try {
    if (sameObject(owned, files.lstatSync(path))) {
      remove(path);
      return;
    }
  } catch {
    // A failed lookup or removal does not justify attempting to remove another object.
  }
  throw new Refusal('secret_cleanup_failed');
}

function releaseLock(files: Filesystem, path: string, lock: fs.Stats, directoryFd: number): void {
  removeOwned(files, path, lock, files.rmdirSync);
  try {
    files.fsyncSync(directoryFd);
  } catch {
    throw new Refusal('secret_cleanup_failed');
  }
}

function publish(files: Filesystem, directory: string, directoryFd: number, operation: Operation,
  generate: (length: number) => Buffer): void {
  const target = join(directory, tokenName);
  const lockPath = join(directory, `.${tokenName}.lock`);
  const temporary = join(directory, `.${tokenName}.tmp`);

  try {
    files.mkdirSync(lockPath, { mode: 0o700 });
  } catch (error) {
    if (filesystemCode(error) === 'EEXIST') throw new Refusal('secret_operation_locked');
    throw error;
  }
  try {
    files.fsyncSync(directoryFd);
  } catch {
    // Preserve the lock for manual inspection and stop before touching the secret.
    throw new Refusal('secret_lock_sync_failed');
  }
  const lock = files.lstatSync(lockPath);
  if (!lock.isDirectory()) throw new Refusal('secret_cleanup_failed');

  let created = false;
  let ownedTemporary: fs.Stats | undefined;
  let publishing = false;
  try {
    const current = statIfPresent(files, target);
    if (operation === 'prepare' && current) throw new Refusal('secret_already_exists');
    if (operation === 'rotate') {
      if (!current) throw new Refusal('secret_missing');
      readExisting(files, target, current);
    }
    if (statIfPresent(files, temporary)) throw new Refusal('secret_temporary_exists');

    const fd = files.openSync(temporary, 'wx', 0o600);
    created = true;
    try {
      ownedTemporary = files.fstatSync(fd);
      files.writeFileSync(fd, generate(32).toString('base64url'));
      files.fchmodSync(fd, mode);
      if (!validTokenFile(files.fstatSync(fd))) throw new Refusal('secret_metadata_invalid');
      files.fsyncSync(fd);
    } finally {
      files.closeSync(fd);
    }

    if (current && !sameObject(current, files.lstatSync(target))) throw new Refusal('secret_invalid');
    publishing = true;
    if (operation === 'prepare') {
      try {
        files.linkSync(temporary, target);
      } catch (error) {
        if (filesystemCode(error) !== 'EEXIST') throw error;
        publishing = false;
        throw new Refusal('secret_already_exists');
      }
      removeOwned(files, temporary, ownedTemporary, files.unlinkSync);
    } else {
      files.renameSync(temporary, target);
    }
    files.fsyncSync(directoryFd);
  } catch (error) {
    if (publishing) throw new Refusal('secret_outcome_unknown');
    try {
      if (created) {
        if (!ownedTemporary) throw new Refusal('secret_cleanup_failed');
        removeOwned(files, temporary, ownedTemporary, files.unlinkSync);
      }
      releaseLock(files, lockPath, lock, directoryFd);
    } catch {
      throw new Refusal('secret_cleanup_failed');
    }
    throw error;
  }

  // The lock is released only after the new name and the temporary-file cleanup are durable.
  releaseLock(files, lockPath, lock, directoryFd);
}

export function administerSecret(directory: string, operation: Operation, files: Filesystem = fs,
  generate: (length: number) => Buffer = randomBytes): string {
  try {
    const directoryFd = files.openSync(directory, O_RDONLY | O_DIRECTORY | O_NOFOLLOW);
    try {
      const stat = files.fstatSync(directoryFd);
      // The named local volume must be writable by its owner without bypassing POSIX permissions.
      if (!stat.isDirectory() || stat.uid !== uid || (stat.mode & 0o700) !== 0o700 ||
          (stat.mode & 0o022) !== 0) throw new Refusal('secret_volume_invalid');
      publish(files, directory, directoryFd, operation, generate);
    } finally {
      files.closeSync(directoryFd);
    }
    return 'ok';
  } catch (error) {
    return error instanceof Refusal ? error.code : 'secret_operation_failed';
  }
}

function main(args: string[]): void {
  const [command, operation] = args;
  if (args.length !== 2 || command !== 'secret' || (operation !== 'prepare' && operation !== 'rotate')) {
    console.error('Usage: node /app/dist/secret-admin.js secret <prepare|rotate>');
    process.exitCode = 2;
    return;
  }
  const result = process.platform === 'linux' && process.arch === 'x64' &&
    process.geteuid?.() === uid && process.getegid?.() === gid
    ? administerSecret(volumePath, operation)
    : 'secret_runtime_invalid';
  if (result === 'ok') console.log('secret_' + (operation === 'prepare' ? 'prepared' : 'rotated'));
  else {
    console.error(result);
    process.exitCode = 1;
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) main(process.argv.slice(2));
