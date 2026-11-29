import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import * as fs from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import test from 'node:test';
import { administerSecret } from '../dist/secret-admin.js';

const first = Buffer.alloc(32, 11);
const next = Buffer.alloc(32, 23);
const token = (bytes) => bytes.toString('base64url');
const failure = (code) => Object.assign(new Error(`Fixture value ${token(first)}`), { code });

function fixture(t) {
  const directory = fs.mkdtempSync(join(tmpdir(), 'crm-secret-admin-'));
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  const target = join(directory, 'crm-file-storage-token');
  const temporary = join(directory, '.crm-file-storage-token.tmp');
  const lock = join(directory, '.crm-file-storage-token.lock');
  const directoryFd = -1;
  const modes = new Map();
  const metadata = (stat) => Object.assign(stat, {
    uid: 0, gid: 10501, mode: (stat.mode & ~0o7777) | (modes.get(stat.ino) ?? 0o755),
  });

  // Keep real link, rename, and exclusive creation. Model POSIX metadata and directory FDs on Windows.
  const files = {
    ...fs,
    openSync(path, flags, mode) {
      if (path === directory) return directoryFd;
      return fs.openSync(path, flags, mode);
    },
    closeSync(fd) { if (fd !== directoryFd) fs.closeSync(fd); },
    fstatSync(fd) { return metadata(fd === directoryFd ? fs.lstatSync(directory) : fs.fstatSync(fd)); },
    lstatSync(path) { return metadata(fs.lstatSync(path)); },
    fchmodSync(fd, mode) { modes.set(fs.fstatSync(fd).ino, mode); },
    fsyncSync(fd) { if (fd !== directoryFd) fs.fsyncSync(fd); },
  };

  return {
    directory, directoryFd, files, target, temporary, lock,
    setMode(path, mode) { modes.set(fs.lstatSync(path).ino, mode); },
    read() { return fs.readFileSync(target, 'utf8'); },
    run(operation, bytes = first) {
      return administerSecret(directory, operation, files, (size) => {
        assert.equal(size, 32);
        return bytes;
      });
    },
  };
}

test('prepares once with the required metadata and syncs the lock, file, publication, and release in order', (t) => {
  const f = fixture(t);
  const sync = f.files.fsyncSync;
  const steps = [];
  f.files.fsyncSync = (fd) => {
    steps.push([
      fd === f.directoryFd ? 'directory' : 'file',
      fs.existsSync(f.lock), fs.existsSync(f.target), fs.existsSync(f.temporary),
    ]);
    sync(fd);
  };
  assert.equal(f.run('prepare'), 'ok');
  assert.deepEqual(steps, [
    ['directory', true, false, false],
    ['file', true, false, true],
    ['directory', true, true, false],
    ['directory', false, true, false],
  ]);
  assert.deepEqual(fs.readdirSync(f.directory), ['crm-file-storage-token']);
  const stat = f.files.lstatSync(f.target);
  assert.deepEqual([stat.uid, stat.gid, stat.mode & 0o7777, stat.size, stat.nlink], [0, 10501, 0o440, 43, 1]);
  assert.equal(f.read(), token(first));
  assert.equal(f.run('prepare', next), 'secret_already_exists');
  assert.equal(f.read(), token(first));
});

test('rotates by replacing the existing name with a complete, synced file', (t) => {
  const f = fixture(t);
  assert.equal(f.run('rotate'), 'secret_missing');
  assert.equal(f.run('prepare'), 'ok');
  const inode = fs.statSync(f.target).ino;
  const sync = f.files.fsyncSync;
  const steps = [];
  f.files.fsyncSync = (fd) => {
    steps.push([fd === f.directoryFd ? 'directory' : 'file', fs.existsSync(f.lock), f.read() === token(next)]);
    sync(fd);
  };
  f.files.renameSync = (from, to) => {
    assert.equal(f.read(), token(first));
    assert.equal(fs.readFileSync(from, 'utf8'), token(next));
    fs.renameSync(from, to);
    assert.equal(f.read(), token(next));
  };
  assert.equal(f.run('rotate', next), 'ok');
  assert.deepEqual(steps, [
    ['directory', true, false], ['file', true, false], ['directory', true, true], ['directory', false, true],
  ]);
  assert.notEqual(fs.statSync(f.target).ino, inode);
  assert.equal(f.files.lstatSync(f.target).mode & 0o7777, 0o440);
  assert.equal(fs.existsSync(f.lock), false);
});

test('reads the entire existing token through short reads and requires EOF at byte 43', (t) => {
  const f = fixture(t);
  assert.equal(f.run('prepare'), 'ok');
  const positions = [];
  f.files.readSync = (fd, buffer, offset, length, position) => {
    const read = fs.readSync(fd, buffer, offset, Math.min(7, length), position);
    positions.push([offset, position, read]);
    return read;
  };
  assert.equal(f.run('rotate', next), 'ok');
  assert.deepEqual(positions, [
    [0, 0, 7], [7, 7, 7], [14, 14, 7], [21, 21, 7], [28, 28, 7], [35, 35, 7], [42, 42, 1], [43, 43, 0],
  ]);
});

test('refuses both early EOF and an extra byte after the recorded length', (t) => {
  const f = fixture(t);
  assert.equal(f.run('prepare'), 'ok');
  f.files.readSync = (fd, buffer, offset, length, position) => position === 0
    ? fs.readSync(fd, buffer, offset, Math.min(5, length), position) : 0;
  assert.equal(f.run('rotate', next), 'secret_invalid');
  assert.equal(f.read(), token(first));

  f.files.readSync = (fd, buffer, offset, length, position) => {
    if (position === 43) fs.appendFileSync(f.target, '\n');
    return fs.readSync(fd, buffer, offset, length, position);
  };
  assert.equal(f.run('rotate', next), 'secret_invalid');
  assert.equal(f.read(), token(first) + '\n');
  assert.equal(fs.existsSync(f.lock), false);
});

test('refuses invalid format, noncanonical Base64url, and invalid POSIX metadata', (t) => {
  const f = fixture(t);
  assert.equal(f.run('prepare'), 'ok');
  for (const invalid of [token(first) + '\n', token(first).slice(0, 42) + 'B', 'a'.repeat(42) + '+']) {
    fs.writeFileSync(f.target, invalid);
    assert.equal(f.run('rotate', next), 'secret_invalid');
    assert.equal(f.read(), invalid);
  }
  fs.writeFileSync(f.target, token(first));
  f.setMode(f.target, 0o2440);
  assert.equal(f.run('rotate', next), 'secret_invalid');
  f.setMode(f.target, 0o440);
  const lstat = f.files.lstatSync;
  for (const field of ['uid', 'gid']) {
    f.files.lstatSync = (path) => Object.assign(lstat(path), path === f.target ? { [field]: 1000 } : {});
    assert.equal(f.run('rotate', next), 'secret_invalid');
  }
  f.files.lstatSync = lstat;
  f.setMode(f.directory, 0o775);
  assert.equal(f.run('rotate', next), 'secret_volume_invalid');
  assert.equal(f.read(), token(first));
});

test('refuses a directory or symbolic link without following or replacing it', (t) => {
  const f = fixture(t);
  fs.mkdirSync(f.target);
  assert.equal(f.run('prepare'), 'secret_already_exists');
  assert.equal(f.run('rotate'), 'secret_invalid');
  fs.rmdirSync(f.target);
  const referent = join(f.directory, 'referent');
  fs.mkdirSync(referent);
  fs.symlinkSync(referent, f.target, process.platform === 'win32' ? 'junction' : 'dir');
  assert.equal(f.run('prepare'), 'secret_already_exists');
  assert.equal(f.run('rotate'), 'secret_invalid');
  assert.equal(fs.lstatSync(f.target).isSymbolicLink(), true);
  assert.deepEqual(fs.readdirSync(referent), []);
});

test('excludes overlapping operations and preserves an unowned lock or temporary file', (t) => {
  const f = fixture(t);
  let rotated;
  let child;
  f.files.linkSync = (from, to) => {
    rotated = f.run('rotate', next);
    const helper = new URL('../dist/secret-admin.js', import.meta.url).href;
    child = spawnSync(process.execPath, ['--input-type=module', '-e', `
      import * as fs from 'node:fs';
      import { administerSecret } from ${JSON.stringify(helper)};
      const directory = process.argv[1];
      const result = administerSecret(directory, 'prepare', {
        ...fs,
        openSync: () => -1,
        closeSync: () => {},
        fstatSync: () => {
          const stat = fs.lstatSync(directory);
          return Object.assign(stat, { uid: 0, mode: (stat.mode & ~0o7777) | 0o755 });
        },
      }, () => { throw new Error('Overlapping preparation reached token generation'); });
      console.log(result);
    `, f.directory], { encoding: 'utf8', timeout: 5000 });
    fs.linkSync(from, to);
  };
  assert.equal(f.run('prepare'), 'ok');
  assert.equal(rotated, 'secret_operation_locked');
  assert.equal(child.status, 0, child.stderr);
  assert.equal(child.stdout.trim(), 'secret_operation_locked');
  fs.mkdirSync(f.lock);
  assert.equal(f.run('rotate', next), 'secret_operation_locked');
  assert.equal(fs.existsSync(f.lock), true);
  fs.rmdirSync(f.lock);
  fs.writeFileSync(f.temporary, 'fixture');
  assert.equal(f.run('rotate', next), 'secret_temporary_exists');
  assert.equal(fs.readFileSync(f.temporary, 'utf8'), 'fixture');
  assert.equal(f.read(), token(first));
});

test('kernel link refuses to overwrite a target that appeared after the check', (t) => {
  const f = fixture(t);
  f.files.linkSync = (from, to) => {
    fs.writeFileSync(to, token(next));
    fs.linkSync(from, to);
  };
  assert.equal(f.run('prepare'), 'secret_already_exists');
  assert.equal(f.read(), token(next));
  assert.equal(fs.existsSync(f.lock), false);
  assert.equal(fs.existsSync(f.temporary), false);
});

test('write, chmod, and file-sync failures preserve the old token and redact diagnostics', (t) => {
  const f = fixture(t);
  assert.equal(f.run('prepare'), 'ok');
  for (const method of ['writeFileSync', 'fchmodSync', 'fsyncSync']) {
    const original = f.files[method];
    f.files[method] = (...args) => {
      if (method === 'fsyncSync' && args[0] === f.directoryFd) return original(...args);
      throw failure('ENOSPC');
    };
    const diagnostic = f.run('rotate', next);
    assert.equal(diagnostic, 'secret_operation_failed');
    assert.equal(diagnostic.includes(token(first)), false);
    assert.equal(diagnostic.includes(token(next)), false);
    assert.deepEqual(fs.readdirSync(f.directory), ['crm-file-storage-token']);
    assert.equal(f.read(), token(first));
    f.files[method] = original;
  }
});

test('does not begin preparation or rotation if the initial lock sync fails', (t) => {
  const f = fixture(t);
  assert.equal(f.run('prepare'), 'ok');
  const positions = [];
  f.files.fsyncSync = (fd) => {
    positions.push([fd, fs.existsSync(f.lock), fs.existsSync(f.temporary)]);
    throw failure('EIO');
  };
  assert.equal(f.run('rotate', next), 'secret_lock_sync_failed');
  assert.equal(f.read(), token(first));
  assert.equal(f.run('rotate', next), 'secret_operation_locked');
  fs.rmdirSync(f.lock);
  fs.unlinkSync(f.target);
  assert.equal(f.run('prepare', next), 'secret_lock_sync_failed');
  assert.equal(fs.existsSync(f.target), false);
  assert.equal(fs.existsSync(f.lock), true);
  assert.deepEqual(positions, [[f.directoryFd, true, false], [f.directoryFd, true, false]]);
});

test('ambiguous directory-sync failure keeps the new name and blocks automatic retry', (t) => {
  const f = fixture(t);
  assert.equal(f.run('prepare'), 'ok');
  const sync = f.files.fsyncSync;
  f.files.fsyncSync = (fd) => {
    if (fd === f.directoryFd && f.read() === token(next)) throw failure('EIO');
    sync(fd);
  };
  assert.equal(f.run('rotate', next), 'secret_outcome_unknown');
  assert.equal(f.read(), token(next));
  assert.equal(f.run('rotate'), 'secret_operation_locked');
  assert.equal(fs.existsSync(f.lock), true);
});

test('reports failure if syncing the removal of a lock fails after publication', (t) => {
  const f = fixture(t);
  const sync = f.files.fsyncSync;
  f.files.fsyncSync = (fd) => {
    if (fd === f.directoryFd && !fs.existsSync(f.lock)) throw failure('EIO');
    sync(fd);
  };
  assert.equal(f.run('prepare'), 'secret_cleanup_failed');
  assert.equal(f.read(), token(first));
  assert.equal(f.run('rotate', next), 'secret_cleanup_failed');
  assert.equal(f.read(), token(next));
  assert.deepEqual(fs.readdirSync(f.directory), ['crm-file-storage-token']);
});

test('syncs the lock removal after a refusal before publication', (t) => {
  const f = fixture(t);
  assert.equal(f.run('prepare'), 'ok');
  const steps = [];
  const sync = f.files.fsyncSync;
  f.files.fsyncSync = (fd) => {
    steps.push([fd, fs.existsSync(f.lock)]);
    if (!fs.existsSync(f.lock)) throw failure('EIO');
    sync(fd);
  };
  assert.equal(f.run('prepare', next), 'secret_cleanup_failed');
  assert.deepEqual(steps, [[f.directoryFd, true], [f.directoryFd, false]]);
  assert.equal(f.read(), token(first));
});

test('ambiguous rename preserves the lock and any remaining staging file', (t) => {
  const f = fixture(t);
  assert.equal(f.run('prepare'), 'ok');
  f.files.renameSync = () => { throw failure('EIO'); };
  assert.equal(f.run('rotate', next), 'secret_outcome_unknown');
  assert.equal(f.read(), token(first));
  assert.equal(fs.existsSync(f.temporary), true);
  assert.equal(f.run('rotate'), 'secret_operation_locked');
});

test('CLI rejects unsupported input and never echoes its arguments', () => {
  const cli = fileURLToPath(new URL('../dist/secret-admin.js', import.meta.url));
  const result = spawnSync(process.execPath, [cli, 'secret', 'unexpected'], { encoding: 'utf8' });
  assert.equal(result.status, 2);
  assert.equal(result.stdout, '');
  assert.match(result.stderr, /Usage: .* secret <prepare\|rotate>/);
  assert.doesNotMatch(result.stderr, /unexpected/);
});
