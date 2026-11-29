import { spawn } from 'node:child_process';
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { lstat, mkdir, open, readFile, realpath, rmdir, stat, unlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { isAbsolute, join, posix, relative, sep } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { isDeepStrictEqual, parseArgs } from 'node:util';

const root = fileURLToPath(new URL('../../', import.meta.url));
const deploy = join(root, 'deploy');
const project = 'crm-core-test';
const image = 'crm-core-v2:dev';
const runner = `${project}-runner`;
const productLabel = 'io.github.dzhazzz.crm-core.product';
const installationLabel = 'io.github.dzhazzz.crm-core.installation-id';
const runLabel = 'io.github.dzhazzz.crm-core.test-run';
const projectLabel = 'com.docker.compose.project';
const uuidV4 = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const secretNames = ['postgres-bootstrap-password', 'crm-postgres-password', 'crm-redis-password', 'redis-acl'];
const fileSecretsByService = {
  postgres: ['postgres-bootstrap-password'],
  app: ['crm-postgres-password', 'crm-redis-password'],
  redis: ['redis-acl'],
};
const storageSecret = 'crm-file-storage-token';
const storageSecretPath = '/run/secrets/' + storageSecret;
const secretVolumeKey = 'file-storage-secret';
const filesVolumeKey = 'files-data';
const filesVolumePath = '/var/lib/crm-files';
const filesConsumer = 'file-storage';
const projectServices = new Set(['app', 'file-storage', 'postgres', 'redis', 'caddy']);
const volumeLabel = 'com.docker.compose.volume';
const secretConsumers = new Set(['app', 'file-storage']);
const startupSuites = ['connections', 'schema', 'recovery'];
let options;

function readOptions() {
  try {
    ({ values: options } = parseArgs({ options: {
      context: { type: 'string' },
      'installation-id': { type: 'string' },
      proxy: { type: 'string', default: 'external-proxy' },
      suite: { type: 'string', default: 'frontend' },
      'allow-interruption': { type: 'boolean' },
    } }));
  } catch {
    throw new RunnerError('Invalid Docker Test Runner arguments');
  }

  check(options.context, 'Provide the local Docker context with --context');
  checkMatch(options['installation-id'] ?? '', uuidV4, 'Provide the expected test UUIDv4 with --installation-id');
  check(['external-proxy', 'caddy'].includes(options.proxy), 'Unknown proxy mode');
  check(['frontend', 'browser', 'setup', 'auth', ...startupSuites].includes(options.suite), 'Unknown test suite');
  if (options.suite === 'recovery') check(options['allow-interruption'], 'Recovery requires explicit --allow-interruption');
  if (options.suite === 'browser') checkEqual(options.proxy, 'external-proxy', 'Browser suite uses the published test loopback port');
}

const env = Object.fromEntries(Object.entries(process.env).filter(([key]) =>
  !/^(?:CRM_|POSTGRES_|REDIS_|CADDY_|COMPOSE_|DOCKER_HOST$|DOCKER_CONTEXT$)/i.test(key)));
const runId = randomUUID();
const interrupt = new AbortController();

class RunnerError extends Error {}

function check(condition, message = 'Invalid or incomplete Runner metadata') {
  if (!condition) throw new RunnerError(message);
}

function checkEqual(actual, expected, message) {
  check(actual === expected, message);
}

function checkDeepEqual(actual, expected, message) {
  check(isDeepStrictEqual(actual, expected), message);
}

function checkMatch(value, pattern, message) {
  check(typeof value === 'string' && pattern.test(value), message);
}

function errorCode(error) {
  return ['EACCES', 'EEXIST', 'EIO', 'EISDIR', 'EMFILE', 'ENOENT', 'ENOSPC', 'ENOTDIR', 'ENOTEMPTY', 'EPERM']
    .includes(error?.code) ? error.code : undefined;
}

function reportError(error) {
  if (error instanceof AggregateError) {
    for (const failure of error.errors) reportError(failure);
  } else if (error instanceof RunnerError) {
    console.error(error.message);
  } else {
    const code = errorCode(error);
    console.error(code ? 'Local Runner operation failed (' + code + ')' : 'Runner encountered invalid or incomplete data');
  }
}

function execute(file, args, { operation, capture = true, variables = env } = {}) {
  const child = spawn(file, args, { cwd: root, env: variables, stdio: ['ignore', capture ? 'pipe' : 'ignore', 'ignore'] });
  let stdout = '';
  child.stdout?.setEncoding('utf8').on('data', chunk => { stdout += chunk; });
  const done = new Promise((resolve, reject) => {
    child.once('error', error => reject(new RunnerError(operation + ' could not start (' + (errorCode(error) ?? 'spawn') + ')')));
    child.once('close', (code, signal) => {
      if (code === 0) resolve(stdout.trim());
      else reject(new RunnerError(operation + ' failed (' + (signal || code || 'unknown status') + ')'));
    });
  });
  return { child, done };
}

function dockerOperation(args) {
  const [command, subcommand] = args;
  if (command === 'compose' && subcommand === '-p') return args.includes('config') ? 'Docker compose config' : 'Docker compose ps';
  return 'Docker ' + command + (['compose', 'context', 'image', 'container', 'volume', 'network'].includes(command)
    ? ' ' + subcommand : '');
}

function docker(args, executionOptions) {
  return execute('docker', ['--context', options.context, ...args], { operation: dockerOperation(args), ...executionOptions }).done;
}

async function dockerJson(...args) {
  const output = await docker(args);
  try {
    return JSON.parse(output);
  } catch {
    throw new RunnerError(dockerOperation(args) + ' returned invalid JSON');
  }
}

async function inventory() {
  const kinds = {
    projects: ['compose', 'ls', '-a', '--format', 'json'],
    containers: ['ps', '-a', '--no-trunc', '--format', '{{.ID}} {{.Names}} {{.State}}'],
    images: ['image', 'ls', '-a', '--no-trunc', '--format', '{{.ID}} {{.Repository}}:{{.Tag}}'],
    volumes: ['volume', 'ls', '--format', '{{.Name}} {{.Labels}}'],
    networks: ['network', 'ls', '--no-trunc', '--format', '{{.ID}} {{.Name}}'],
  };
  return Object.fromEntries(await Promise.all(Object.entries(kinds).map(async ([kind, args]) => {
    const result = kind === 'projects' ? await dockerJson(...args) : await docker(args);
    return [kind, kind === 'projects' ? result.map(row => row.Name).sort() : result.split('\n').filter(Boolean).sort()];
  })));
}

function logInventory(phase, inventory) {
  console.log('Docker ' + phase + ':', JSON.stringify(Object.fromEntries(
    Object.entries(inventory).map(([kind, rows]) => [kind, rows.length]))));
}

function assertOwner(labels, name) {
  check(labels?.[projectLabel] === project && labels?.[productLabel] === 'crm-core-v2'
    && labels?.[installationLabel] === options['installation-id'], `Ownership labels do not match for ${name}`);
}

function assertConfiguredOwner(labels, name) {
  check(labels?.[productLabel] === 'crm-core-v2'
    && labels?.[installationLabel] === options['installation-id'], `Configured installation ID does not match for ${name}`);
}

async function inspectImage(tag, platformInspect, service) {
  const [reference] = await dockerJson('image', 'inspect', tag);
  const [result] = platformInspect
    ? await dockerJson('image', 'inspect', '--platform', 'linux/amd64', tag)
    : [reference];
  check(result.Os === 'linux' && result.Architecture === 'amd64', `Unexpected image Os or Architecture for ${service}`);
  if (tag === image) {
    checkEqual(result.Config.WorkingDir, '/app', 'Unexpected CRM image working directory');
    check(JSON.stringify(result.Config.Entrypoint) === '["node"]', 'Unexpected CRM image entrypoint');
    checkDeepEqual(Object.keys(result.Config.Volumes ?? {}), [], 'CRM runner image would create anonymous volumes');
    const imageVariables = new Set(['PATH', 'NODE_VERSION', 'YARN_VERSION', 'NODE_ENV']);
    check(Array.isArray(result.Config.Env) && result.Config.Env.every(entry =>
      typeof entry === 'string' && entry.includes('=') && imageVariables.has(entry.split('=', 1)[0])),
    'Unexpected CRM runner image environment');
  }
  return { id: reference.Id, manifest: platformInspect ? result.Descriptor?.digest : undefined,
    environment: tag === image ? result.Config.Env : undefined };
}

function assertImage(container, expected, message) {
  checkEqual(container.Image, expected.id, message);
  if (expected.manifest && container.ImageManifestDescriptor) {
    checkEqual(container.ImageManifestDescriptor.digest, expected.manifest, message);
  }
}

async function secretPaths(config) {
  const secretRoot = join(deploy, 'secrets', 'test');
  const canonical = await realpath(secretRoot);
  checkEqual(canonical, join(await realpath(join(deploy, 'secrets')), 'test'),
    'Test secret directory must not redirect outside itself');
  const canonicalFiles = new Set();
  const entries = [];
  for (const name of secretNames) {
    const source = config.secrets?.[name]?.file;
    check(typeof source === 'string' && isAbsolute(source), 'Missing test secret file for ' + name);
    const file = await realpath(source);
    const path = relative(canonical, file);
    check(path && !path.startsWith('..' + sep) && path !== '..' && !isAbsolute(path)
      && (await stat(file)).isFile() && !canonicalFiles.has(file), 'Expected a separate test secret file for ' + name);
    canonicalFiles.add(file);
    entries.push([name, source]);
  }
  return Object.fromEntries(entries);
}

function containerEnv(container) {
  return Object.fromEntries(container.Config.Env.map(entry => {
    const separator = entry.indexOf('=');
    return [entry.slice(0, separator), entry.slice(separator + 1)];
  }));
}

function containerRunning(container, where) {
  const running = container?.State?.Running;
  check(typeof running === 'boolean', where + ': missing or invalid State.Running');
  return running;
}

function assertSecretMount(container, secret, source) {
  const mounts = container.Mounts.filter(item => item.Destination === '/run/secrets/' + secret);
  check(mounts.length === 1 && mounts[0].Type === 'bind' && mounts[0].RW === false,
    'Expected one read-only bind mount for ' + secret);
  check(absoluteBindPath(source) && mounts[0].Source === source, 'Unexpected source for ' + secret);
}

function assertFileSecrets(config, running, sources) {
  for (const [service, secrets] of Object.entries(fileSecretsByService)) {
    const where = 'Service ' + service;
    const declared = composeMounts(config.services[service], where);
    const { configured } = engineMounts(running[service], where);
    for (const secret of secrets) {
      const target = '/run/secrets/' + secret;
      const entries = declared.filter(mount => mount.target === target
        || (mount.type === 'secret' && mount.source === secret));
      check(entries.length === 1 && entries[0].type === 'secret'
        && entries[0].source === secret && entries[0].target === target,
      where + ': invalid or missing Compose declaration for ' + secret);
      const binds = configured.filter(mount => mount.target === target);
      check(binds.length === 1 && binds[0].type === 'bind'
        && binds[0].source === sources[secret] && binds[0].readOnly === true,
      where + ': invalid or missing read-only HostConfig bind for ' + secret);
      assertSecretMount(running[service], secret, sources[secret]);
    }
  }
}

function isRecord(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function optionalList(value, field) {
  check(value == null || Array.isArray(value), 'Invalid ' + field);
  return value ?? [];
}

function absoluteTarget(value) {
  return typeof value === 'string' && /^\/(?!\/)/.test(value) && !/[\0\r\n]/.test(value);
}

function absoluteBindPath(value) {
  return absoluteTarget(value) || (typeof value === 'string' && !/[\0\r\n]/.test(value)
    && /^(?:[a-z]:[\\/]|\\\\[^\\/]+[\\/][^\\/]+)/i.test(value));
}

function emptyOptions(value) {
  return value === null || (isRecord(value) && Object.keys(value).length === 0);
}

function verifyStorageVolume(config, live) {
  const setting = config.volumes?.[secretVolumeKey];
  const name = project + '_' + secretVolumeKey;
  check(setting?.name === name && config.volumes?.[filesVolumeKey]?.name === project + '_' + filesVolumeKey,
    'Expected separate Compose volumes for File Storage data and service secret');
  check(setting.driver === 'local' && [undefined, false].includes(setting.external)
    && (setting.driver_opts === undefined || emptyOptions(setting.driver_opts)),
  'Expected the standard local driver for the Compose File Storage secret volume');
  assertConfiguredOwner(setting.labels, name);
  // Compose can add its reserved labels when it creates the volume.
  check(config.name === project && [undefined, project].includes(setting.labels[projectLabel])
    && [undefined, secretVolumeKey].includes(setting.labels[volumeLabel]), 'Unexpected Compose File Storage volume labels');
  check(live?.Name === name && live.Driver === 'local' && live.Scope === 'local'
    && Object.hasOwn(live, 'Options') && emptyOptions(live.Options) && absoluteTarget(live.Mountpoint),
  'Invalid Engine File Storage secret volume name, Driver, Scope, Options or Mountpoint');
  assertOwner(live.Labels, name);
  check(live.Labels[volumeLabel] === secretVolumeKey, 'Unexpected Engine File Storage volume label');
  return { key: secretVolumeKey, name, target: storageSecretPath, mountpoint: live.Mountpoint, readOnly: true };
}

function withinPath(path, parent) {
  const suffix = posix.relative(parent, path);
  return suffix === '' || (suffix !== '..' && !suffix.startsWith('../') && !posix.isAbsolute(suffix));
}

function pathsOverlap(path, other) {
  return absoluteTarget(path) && absoluteTarget(other) && (withinPath(path, other) || withinPath(other, path));
}

function referencesVolume(mount, volume) {
  // Compare only explicit Docker names and lexical paths reported in the same path form.
  return mount.name === volume.name || mount.name === volume.key || pathsOverlap(mount.target, volume.target)
    || (mount.type === 'bind' && pathsOverlap(mount.source, volume.mountpoint));
}

function assertStorageMount(mounts, volume, expected, consumer, where) {
  const matches = mounts.filter(mount => referencesVolume(mount, volume));
  check(consumer ? matches.length === 1 && expected(matches[0]) : matches.length === 0,
    where + ': unexpected or missing ' + volume.key + ' mount');
}

function assertNoInheritedStorageVolumes(container, refs, resolveRef, hasProtectedMount, where) {
  const active = new Set();
  const checked = new Set();
  function visit(parent) {
    check(!active.has(parent), where + ': cyclic volumes_from chain');
    if (checked.has(parent)) return;
    active.add(parent);
    for (const reference of optionalList(refs(parent), where + ' volumes_from list')) {
      check(typeof reference === 'string' && reference.length > 0, where + ': invalid volumes_from reference');
      const source = resolveRef(parent, reference.replace(/:(?:ro|rw)$/, ''));
      check(source, where + ': cannot resolve volumes_from chain');
      check(!hasProtectedMount(source), where + ': protected File Storage mount inherited through volumes_from');
      visit(source);
    }
    active.delete(parent);
    checked.add(parent);
  }
  visit(container);
}

function mountRecord(type, source, target, readOnly, opts, where) {
  check(['bind', 'volume', 'tmpfs'].includes(type) && absoluteTarget(target), where + ': invalid mount type or destination');
  check(readOnly === undefined || typeof readOnly === 'boolean', where + ': invalid read-only flag');
  check(type !== 'bind' || absoluteBindPath(source), where + ': missing or invalid bind Source');
  check(type !== 'volume' || source === undefined || typeof source === 'string', where + ': invalid volume name');
  check((opts.subpath === undefined || typeof opts.subpath === 'string')
    && (opts.noCopy === undefined || typeof opts.noCopy === 'boolean'), where + ': invalid volume options');
  return { type, source, target, readOnly, name: type === 'volume' ? source : undefined, ...opts };
}

function composeMounts(setting, where) {
  check(isRecord(setting), where + ': missing service configuration');
  const mounts = optionalList(setting.volumes, where + ' volumes').map(mount => {
    check(isRecord(mount), where + ': invalid Compose volume entry');
    check(mount.volume == null || isRecord(mount.volume), where + ': invalid Compose volume options');
    return mountRecord(mount.type, mount.source, mount.target, mount.read_only,
      { subpath: mount.volume?.subpath, noCopy: mount.volume?.nocopy }, where);
  });
  for (const [kind, list, directory] of [['secret', setting.secrets, '/run/secrets'], ['config', setting.configs, '/']]) {
    for (const entry of optionalList(list, where + ' ' + kind + 's')) {
      const source = typeof entry === 'string' ? entry : entry?.source;
      const target = typeof entry === 'string' ? entry : entry?.target ?? source;
      check(typeof source === 'string' && source && typeof target === 'string' && target,
        where + ': invalid Compose ' + kind + ' entry');
      check(kind !== 'secret' || source !== storageSecret, where + ': unexpected Compose File Storage secret');
      mounts.push({ type: kind, source, target: posix.resolve(directory, target) });
    }
  }
  for (const entry of optionalList(setting.tmpfs, where + ' tmpfs')) {
    const target = typeof entry === 'string' ? entry.split(':', 1)[0] : undefined;
    check(absoluteTarget(target), where + ': invalid Compose tmpfs destination');
    mounts.push({ type: 'tmpfs', target });
  }
  return mounts;
}

function engineMounts(container, where) {
  const host = container.HostConfig;
  check(isRecord(host) && Array.isArray(container.Mounts), where + ': missing Engine mount information');
  const configured = optionalList(host.Mounts, where + ' HostConfig.Mounts').map(mount => {
    check(isRecord(mount), where + ': invalid HostConfig.Mounts entry');
    check(mount.VolumeOptions == null || isRecord(mount.VolumeOptions), where + ': invalid HostConfig.Mounts VolumeOptions');
    return mountRecord(mount.Type, mount.Source, mount.Target, mount.ReadOnly,
      { subpath: mount.VolumeOptions?.Subpath, noCopy: mount.VolumeOptions?.NoCopy, longSyntax: true }, where);
  });
  const effective = container.Mounts.map(mount => {
    check(isRecord(mount) && typeof mount.RW === 'boolean', where + ': missing or invalid Mounts.RW');
    check(mount.Type !== 'volume' || (typeof mount.Name === 'string' && mount.Name.length > 0
      && typeof mount.Driver === 'string' && mount.Driver.length > 0), where + ': missing Mounts.Name or Mounts.Driver');
    return mountRecord(mount.Type, mount.Type === 'volume' ? mount.Name : mount.Source, mount.Destination,
      !mount.RW, { driver: mount.Driver }, where);
  });
  for (const bind of optionalList(host.Binds, where + ' HostConfig.Binds')) {
    const match = typeof bind === 'string' && /^(.+?):(\/[^:]*)(?::([^:]+))?$/.exec(bind);
    check(match, where + ': invalid HostConfig.Binds entry');
    const [, source, target, mode] = match;
    const type = absoluteBindPath(source) ? 'bind' : 'volume';
    check(type === 'bind' || /^[a-z0-9][a-z0-9_.-]*$/i.test(source), where + ': invalid HostConfig.Binds source');
    const access = mode?.split(',').filter(flag => flag === 'ro' || flag === 'rw') ?? [];
    check(access.length <= 1, where + ': invalid HostConfig.Binds access mode');
    const readOnly = access[0] === 'ro';
    const matches = effective.filter(mount => mount.target === target);
    check(matches.length === 1 && matches[0].type === type && matches[0].source === source
      && matches[0].readOnly === readOnly, where + ': HostConfig.Binds and Mounts disagree on type, Source, destination or access mode');
    configured.push(mountRecord(type, source, target, readOnly, {}, where));
  }
  check(host.Tmpfs == null || isRecord(host.Tmpfs), where + ': invalid HostConfig.Tmpfs');
  for (const [target, mode] of Object.entries(host.Tmpfs ?? {})) {
    check(typeof mode === 'string', where + ': invalid HostConfig.Tmpfs options');
    configured.push(mountRecord('tmpfs', undefined, target, undefined, {}, where));
  }
  return { configured, effective };
}

function assertContainerIsolation(container, mounts, engineSocket, where) {
  const host = container.HostConfig;
  check(host.Privileged === false && typeof host.NetworkMode === 'string' && !host.NetworkMode.startsWith('host')
    && [host.PidMode, host.IpcMode, host.UTSMode, host.UsernsMode, host.CgroupnsMode]
      .every(mode => mode === undefined || (typeof mode === 'string' && mode !== 'host')),
  where + ': unsupported Docker privileges or namespaces');
  assertNoDockerMount(mounts, engineSocket, where);
  check(optionalList(container.Config?.Env, where + ' environment').every(entry =>
    typeof entry === 'string' && entry.includes('=') && !/^DOCKER_(?:HOST|CONTEXT|CERT_PATH|TLS_VERIFY)=/i.test(entry)),
  where + ': invalid environment or Docker endpoint configuration');
}

function assertNoDockerMount(mounts, engineSocket, where) {
  const dockerEndpoint = /(?:^|[\\/])(?:docker\.sock|docker_engine|dockerDesktop(?:Linux|Windows)Engine)(?:$|[\\/])/i;
  const namedPipe = /^[\\/]{2}[.?][\\/]pipe[\\/]/i;
  const unixSockets = ['/var/run/docker.sock', '/run/docker.sock', engineSocket];
  check(!mounts.some(mount => dockerEndpoint.test(mount.source ?? '') || dockerEndpoint.test(mount.target)
    || (mount.type === 'bind' && (namedPipe.test(mount.source)
      || unixSockets.some(socket => pathsOverlap(mount.source, socket))))),
  where + ': Docker endpoint or named pipe mount');
}

function assertComposeStorageMounts(config, volumes, containers, engineSocket) {
  const services = Object.entries(config.services);
  const declared = new Map(services.map(([service, setting]) => {
    const where = projectServices.has(service) ? 'Compose service ' + service : 'Other Compose service';
    const mounts = composeMounts(setting, where).map(mount => mount.type === 'volume'
      ? { ...mount, name: config.volumes[mount.source]?.name ?? mount.source } : mount);
    assertNoDockerMount(mounts, engineSocket, where);
    return [service, mounts];
  }));
  for (const [service] of services) {
    const where = projectServices.has(service) ? 'Compose service ' + service : 'Other Compose service';
    for (const volume of volumes) {
      assertStorageMount(declared.get(service), volume, mount => mount.type === 'volume' && mount.source === volume.key
        && mount.target === volume.target && (volume.readOnly ? mount.readOnly === true : mount.readOnly !== true)
        && (!volume.readOnly || (mount.subpath === storageSecret && mount.noCopy === true))
        && (volume.readOnly || !mount.subpath),
      volume.readOnly ? secretConsumers.has(service) : service === filesConsumer, where);
    }
    assertNoInheritedStorageVolumes(service,
      source => typeof source === 'string' ? config.services[source].volumes_from : source.HostConfig.VolumesFrom,
      (source, reference) => {
        if (typeof source !== 'string') return findProjectContainer(containers, reference);
        if (reference.startsWith('container:')) return findProjectContainer(containers, reference.slice('container:'.length));
        return declared.has(reference) ? reference : undefined;
      },
      source => (typeof source === 'string' ? declared.get(source) : engineMounts(source, where).effective)
        .some(mount => volumes.some(volume => referencesVolume(mount, volume))), where);
  }
}

function findProjectContainer(containers, reference) {
  const matches = containers.filter(container => container.Name === '/' + reference.replace(/^\//, '') ||
    (/^[a-f0-9]{1,64}$/.test(reference) && container.Id.startsWith(reference)));
  return matches.length === 1 ? matches[0] : undefined;
}

function assertEngineStorageMounts(container, volumes, { role, syntheticSource, engineSocket, where }) {
  const { configured, effective } = engineMounts(container, where);
  assertContainerIsolation(container, [...configured, ...effective], engineSocket, where);
  for (const volume of volumes) {
    const consumer = volume.readOnly ? secretConsumers.has(role) : role === filesConsumer;
    for (const [field, mounts] of [['HostConfig.Mounts/Binds/Tmpfs', configured], ['Mounts', effective]]) {
      const isConfigured = mounts === configured;
      const synthetic = volume.readOnly && syntheticSource !== undefined;
      const syntheticMount = mount => mount.type === 'bind' && mount.target === volume.target
        && mount.readOnly === true && mount.source === syntheticSource
        && (!isConfigured || mount.longSyntax === true)
        && !volumes.some(protectedVolume => pathsOverlap(mount.source, protectedVolume.mountpoint));
      assertStorageMount(mounts, volume, synthetic ? syntheticMount : mount =>
        mount.type === 'volume' && mount.name === volume.name && mount.target === volume.target
        && (volume.readOnly ? mount.readOnly === true : isConfigured ? mount.readOnly !== true : mount.readOnly === false)
        && (isConfigured
          ? mount.longSyntax && (volume.readOnly ? mount.subpath === storageSecret && mount.noCopy === true : !mount.subpath)
          : mount.driver === 'local'),
      consumer || synthetic, where + ' ' + field);
    }
  }
  return { configured, effective };
}

function assertProjectStorageMounts(containers, volumes, consumers, engineSocket) {
  const checked = new Map();
  for (const container of containers) {
    const location = 'Project container ' + container.Id.slice(0, 12);
    assertOwner(container.Config.Labels, location);
    const service = container.Config.Labels['com.docker.compose.service'];
    const role = consumers[service]?.Id === container.Id ? service : undefined;
    checked.set(container, assertEngineStorageMounts(container, volumes, { role, engineSocket, where: location }));
  }
  for (const container of containers) {
    assertNoInheritedStorageVolumes(container, source => source.HostConfig.VolumesFrom,
      (_source, reference) => findProjectContainer(containers, reference),
      source => checked.get(source).effective.some(mount => volumes.some(volume => referencesVolume(mount, volume))),
      'Project container ' + container.Id.slice(0, 12));
  }
}

async function preflight(before, platformInspect, engineSocket) {
  const compose = ['compose', '-p', project, '--env-file', join(deploy, '.env.test'),
    '-f', join(deploy, 'compose.yaml'), '-f', join(deploy, 'compose.' + options.proxy + '.yaml')];
  check(!before.containers.some(row => row.split(' ')[1] === runner), `Previous runner exists: ${runner}`);
  const config = await dockerJson(...compose, 'config', '--format', 'json');
  checkEqual(config?.name, project, 'Unexpected Compose project name');
  checkEqual(config.services?.app?.image, image, 'Unexpected Compose app image');
  check(isRecord(config.services) && isRecord(config.volumes) && isRecord(config.networks), 'Incomplete Compose project configuration');
  const app = config.services.app.environment;
  check(isRecord(app), 'Missing Compose app environment');
  for (const [key, value] of Object.entries({
    CRM_PG_HOST: 'postgres', CRM_PG_PORT: '5432', CRM_PG_USER: 'crm_app',
    CRM_REDIS_HOST: 'redis', CRM_REDIS_PORT: '6379', CRM_REDIS_USER: 'crm-app',
    CRM_PG_PASSWORD_FILE: '/run/secrets/crm-postgres-password',
    CRM_REDIS_PASSWORD_FILE: '/run/secrets/crm-redis-password',
  })) check(app[key] === value, `Unexpected test connection setting ${key}`);
  check(typeof app.CRM_PG_DATABASE === 'string' && app.CRM_PG_DATABASE && !['postgres', 'template0', 'template1', 'crm_test_bootstrap', 'crm_test_template'].includes(app.CRM_PG_DATABASE),
    'Use an application database separate from the maintenance database and templates');
  checkDeepEqual(Object.keys(config.services['file-storage']?.networks ?? {}), ['files'], 'Unexpected File Storage networks');
  checkDeepEqual(Object.keys(config.services).filter(service => Object.hasOwn(config.services[service]?.networks ?? {}, 'files')).sort(),
    ['app', 'file-storage'], 'Only app and file-storage may join the internal file network');

  const secrets = await secretPaths(config);
  const services = ['app', ...(options.proxy === 'caddy' ? ['caddy'] : []), 'file-storage', 'postgres', 'redis'];
  const ids = await docker([...compose, 'ps', '-a', '-q']);
  check(ids, 'Prepare and start the approved test project first');
  const composeIds = ids.split(/\s+/);
  const projectIds = await docker(['ps', '-a', '-q', '--no-trunc', '--filter', 'label=' + projectLabel + '=' + project]);
  check(projectIds, 'Cannot enumerate the test project containers');
  const allIds = projectIds.split(/\s+/);
  const projectContainers = await dockerJson('container', 'inspect', ...allIds);
  check(Array.isArray(projectContainers) && projectContainers.length === allIds.length
    && allIds.every(id => /^[a-f0-9]{64}$/.test(id) && projectContainers.some(c => c?.Id === id)),
    'Incomplete test project container metadata');
  for (const container of projectContainers) {
    assertOwner(container.Config?.Labels, 'test project container');
    containerRunning(container, 'Test project container');
  }
  const containers = projectContainers.filter(container => composeIds.some(id => container.Id.startsWith(id)));
  checkEqual(containers.length, composeIds.length, 'Compose and Engine disagree about test project containers');
  const running = {};
  const appImage = await inspectImage(image, platformInspect, 'app');
  for (const container of containers) {
    const service = container.Config.Labels?.['com.docker.compose.service'];
    const oneOff = container.Config.Labels['com.docker.compose.oneoff'];
    check(services.includes(service) && !running[service] && container.State.Running === true
      && typeof oneOff === 'string' && oneOff.toLowerCase() === 'false',
    'Expected exactly one running Compose container per selected service');
    assertOwner(container.Config.Labels, service);
    assertConfiguredOwner(config.services[service].labels, service);
    const expectedImage = service === 'app' ? appImage : await inspectImage(config.services[service].image, platformInspect, service);
    assertImage(container, expectedImage, `Container image differs for ${service}`);
    check(isRecord(config.services[service]?.networks) && isRecord(container.NetworkSettings?.Networks),
      'Missing Compose or Engine network attachments for ' + service);
    const expectedNetworks = Object.keys(config.services[service].networks).map(key => `${project}_${key}`).sort();
    checkDeepEqual(Object.keys(container.NetworkSettings.Networks).sort(), expectedNetworks, `Unexpected networks for ${service}`);
    for (const network of Object.values(container.NetworkSettings.Networks)) {
      check(Array.isArray(network?.Aliases) && network.Aliases.includes(service), `Missing service alias for ${service}`);
      check(network.Aliases.every(alias => alias === service || !services.includes(alias)),
        `Conflicting service alias for ${service}`);
    }
    running[service] = container;
  }
  checkDeepEqual(Object.keys(running).sort(), services, 'Test stack is incomplete');
  check(['data', 'files', 'edge'].every(key => Object.hasOwn(config.networks, key)), 'Missing required Compose test network');
  for (const [key, setting] of Object.entries(config.networks)) {
    assertConfiguredOwner(setting?.labels, 'Compose network');
    checkEqual(setting.name, `${project}_${key}`, 'Unexpected Compose network name');
    const expectedInternal = key === 'data' || key === 'files';
    // Compose can omit the default false value on a non-internal network.
    const declaredInternal = setting.internal === undefined ? false : setting.internal;
    checkEqual(setting.driver, 'bridge', 'Unexpected Compose network Driver');
    checkEqual(declaredInternal, expectedInternal, 'Unexpected Compose network Internal flag');
    const [live] = await dockerJson('network', 'inspect', setting.name);
    assertOwner(live?.Labels, 'Engine network');
    checkEqual(live.Name, setting.name, 'Compose and Engine network Name differ');
    checkEqual(live.Driver, setting.driver, 'Compose and Engine network Driver differ');
    checkEqual(live.Internal, declaredInternal, 'Compose and Engine network Internal flag differs');
    check(live.Containers == null || isRecord(live.Containers), 'Invalid Engine network Containers');
    checkDeepEqual(Object.keys(live.Containers ?? {}).sort(), containers
      .filter(container => container.NetworkSettings.Networks[setting.name]).map(container => container.Id).sort(),
    'Unexpected Engine network attachment');
  }
  let secretVolume;
  let filesVolume;
  for (const [key, setting] of Object.entries(config.volumes)) {
    assertConfiguredOwner(setting?.labels, 'Compose volume');
    checkEqual(setting.name, project + '_' + key, 'Unexpected Compose volume name');
    const [live] = await dockerJson('volume', 'inspect', setting.name);
    assertOwner(live?.Labels, 'Engine volume');
    checkEqual(live.Name, setting.name, 'Compose and Engine volume Name differ');
    check(typeof live.Driver === 'string' && live.Driver.length > 0
      && (setting.driver === undefined || live.Driver === setting.driver), 'Invalid or inconsistent Engine volume Driver');
    if (key === secretVolumeKey) secretVolume = verifyStorageVolume(config, live);
    if (key === filesVolumeKey) {
      check(setting.driver === 'local' && live.Name === setting.name && live.Driver === 'local' && live.Scope === 'local'
        && live.Labels[volumeLabel] === filesVolumeKey
        && absoluteTarget(live.Mountpoint), 'Invalid Engine files-data Name, Driver, labels or Mountpoint');
      filesVolume = { key, name: live.Name, target: filesVolumePath, mountpoint: live.Mountpoint, readOnly: false };
    }
  }
  check(secretVolume && filesVolume, 'Missing protected File Storage volumes');
  const protectedVolumes = [secretVolume, filesVolume];
  assertComposeStorageMounts(config, protectedVolumes, projectContainers, engineSocket);
  assertProjectStorageMounts(projectContainers, protectedVolumes, { app: running.app, 'file-storage': running['file-storage'] }, engineSocket);
  check(running.postgres.Mounts.some(mount => mount.Type === 'volume'
    && mount.Name === `${project}_postgres-data` && mount.Destination === '/var/lib/postgresql/data'),
  'PostgreSQL does not mount the test data volume');
  checkEqual(running['file-storage'].Config.User, '10501:10501', 'Unexpected File Storage Config.User');
  checkEqual(running['file-storage'].HostConfig.ReadonlyRootfs, true, 'Expected a read-only File Storage root filesystem');
  for (const service of ['file-storage', 'postgres', 'redis']) {
    const bindings = running[service].HostConfig.PortBindings;
    check(bindings == null || isRecord(bindings), 'Invalid HostConfig.PortBindings for ' + service);
    checkEqual(Object.keys(bindings ?? {}).length, 0, `Unexpected published port on ${service}`);
  }
  assertFileSecrets(config, running, secrets);
  if (options.proxy === 'caddy') {
    for (const [key, target] of [['caddy-data', '/data'], ['caddy-config', '/config']]) {
      check(running.caddy.Mounts.some(mount => mount.Type === 'volume'
        && mount.Name === `${project}_${key}` && mount.Destination === target), `Unexpected Caddy mount on ${target}`);
    }
    if (options.suite === 'frontend') {
      checkEqual(config.services.caddy.environment.CRM_DOMAIN, 'http://caddy',
        'Use CRM_DOMAIN=http://caddy for the local Caddy HTTP suite');
      checkEqual(containerEnv(running.caddy).CRM_DOMAIN, 'http://caddy', 'Running Caddy does not use the test HTTP host');
    }
  }
  checkEqual(containerEnv(running.postgres).POSTGRES_DB, app.CRM_PG_DATABASE, 'PostgreSQL database setting differs');
  const actualApp = containerEnv(running.app);
  check(actualApp.CRM_PUBLIC_ORIGIN === app.CRM_PUBLIC_ORIGIN, 'Running app origin differs');
  for (const key of Object.keys(app).filter(key => /^CRM_(PG|REDIS)_/.test(key))) {
    check(actualApp[key] === app[key], 'Running app connection configuration differs');
  }
  console.log(`Verified ${project} with ${options.proxy}`);
  return { running, secrets, protectedVolumes, engineSocket, database: app.CRM_PG_DATABASE, publicOrigin: app.CRM_PUBLIC_ORIGIN, appImage,
    appPorts: config.services.app.ports };
}

function requireNotInterrupted() {
  interrupt.signal.throwIfAborted();
}

async function waitMarker(file, expected, attached) {
  const deadline = Date.now() + 20_000;
  while (Date.now() < deadline) {
    requireNotInterrupted();
    const value = await readFile(file, 'utf8').catch(error => {
      if (error.code !== 'ENOENT') throw error;
    });
    if (value === expected) return;
    const completed = await Promise.race([attached.completion, delay(100, false)]);
    if (completed) throw completed.error ?? new RunnerError('Runner exited before recovery marker ' + expected);
  }
  throw new RunnerError('Timed out waiting for recovery marker ' + expected);
}

async function waitAttached(attached) {
  while (true) {
    requireNotInterrupted();
    const completed = await Promise.race([attached.completion, delay(100, false)]);
    if (completed) {
      if (completed.error) throw completed.error;
      return;
    }
  }
}

function bind(source, target, readonly = true) {
  check(!source.includes(','), 'Bind sources must not contain commas');
  return ['--mount', `type=bind,source=${source},target=${target}${readonly ? ',readonly' : ''}`];
}

function appLoopbackPort(fixture) {
  const ports = fixture.running.app.NetworkSettings.Ports['3000/tcp'];
  check(ports?.length === 1 && ports[0].HostIp === '127.0.0.1'
    && fixture.appPorts?.length === 1 && fixture.appPorts[0].host_ip === ports[0].HostIp
    && String(fixture.appPorts[0].published) === ports[0].HostPort && /^\d+$/.test(ports[0].HostPort),
  'Expect a single test app port published on loopback');
  return ports[0].HostPort;
}

async function runBrowser(baseURL, journal) {
  requireNotInterrupted();
  const cli = join(root, 'node_modules', '@playwright', 'test', 'cli.js');
  check((await stat(cli)).isFile(), 'Prepare the locked Playwright dependencies and browsers on the test host');
  const args = [cli, 'test', '--config', 'frontend/playwright.config.mjs'];
  const { child, done } = execute(process.execPath, args, {
    operation: 'Playwright tests',
    capture: false,
    variables: { ...env, CRM_TEST_BASE_URL: baseURL },
  });
  journal.browser = child;
  journal.attached = { completion: done.then(() => ({}), error => ({ error })) };
  await waitAttached(journal.attached);
  console.log('Playwright tests passed');
  journal.browser = undefined;
  journal.attached = undefined;
}

async function createStartupToken(state) {
  const source = join(state, 'startup-token');
  const handle = await open(source, 'wx', 0o600);
  try {
    await handle.writeFile(randomBytes(32).toString('base64url'));
    return { source, info: await handle.stat({ bigint: true }) };
  } finally {
    await handle.close();
  }
}

async function assertRunnerStorageIsolation(container, fixture, state, suite, command, variables, startupToken, expectedMounts) {
  const where = 'Docker Test Runner';
  const inherited = optionalList(container.HostConfig?.VolumesFrom, where + ' VolumesFrom');
  check(inherited.length === 0, where + ' must not inherit any volumes');
  const synthetic = startupSuites.includes(suite);
  check(synthetic === (startupToken !== undefined), where + ': unexpected or missing synthetic startup-token');
  if (synthetic) {
    const { source, info } = startupToken;
    checkEqual(source, join(state, 'startup-token'), where + ': invalid synthetic startup-token path');
    const current = await lstat(source, { bigint: true });
    check(current.isFile() && await realpath(source) === join(await realpath(state), 'startup-token')
      && info?.isFile() && ['size', 'mode', 'birthtimeNs', 'ctimeNs', 'mtimeNs'].every(key => current[key] === info[key]),
    where + ': invalid synthetic startup-token source');
  }
  const { configured, effective } = assertEngineStorageMounts(container, fixture.protectedVolumes, {
    syntheticSource: startupToken?.source, engineSocket: fixture.engineSocket, where,
  });
  for (const mounts of [configured, effective]) {
    check(mounts.length === expectedMounts.length && expectedMounts.every(expected => mounts.some(mount =>
      mount.type === 'bind' && mount.source === expected.source && mount.target === expected.target
      && (expected.readOnly ? mount.readOnly === true : mounts === configured ? mount.readOnly !== true : mount.readOnly === false))),
    where + ': unexpected bind source, destination or access mode');
  }
  check(JSON.stringify(container.Config.Entrypoint) === '["node"]' &&
    JSON.stringify(container.Config.Cmd) === JSON.stringify(command), where + ': unexpected entrypoint or arguments');
  const expected = new Map([...fixture.appImage.environment, ...variables].map(entry => [entry.split('=', 1)[0], entry]));
  check(Array.isArray(container.Config.Env), where + ': missing environment metadata');
  for (const variable of container.Config.Env) {
    check(typeof variable === 'string' && variable.includes('='), where + ': invalid environment entry');
    const name = variable.split('=', 1)[0];
    check(expected.get(name) === variable, where + ': unexpected environment entry');
    expected.delete(name);
  }
  check(expected.size === 0, where + ': missing configured environment entries');
}

async function runContainerSuite(suite, fixture, state, journal) {
  requireNotInterrupted();
  const usesAudit = suite === 'recovery';
  const usesCaddy = suite === 'frontend' && options.proxy === 'caddy';
  const command = ['/app/docker-test-inside.mjs', suite];
  const variables = [
    'CRM_PG_DATABASE=' + fixture.database,
    'CRM_PUBLIC_ORIGIN=' + fixture.publicOrigin,
    'CRM_TEST_BASE_URL=' + (options.proxy === 'caddy' ? 'http://caddy' : 'http://app:3000'),
  ];
  const expectedMounts = [
    { source: join(root, 'backend', 'test'), target: '/app/backend/test', readOnly: true },
    { source: join(root, 'frontend', 'test'), target: '/app/frontend/test', readOnly: true },
    { source: fileURLToPath(new URL('./inside.mjs', import.meta.url)), target: '/app/docker-test-inside.mjs', readOnly: true },
  ];
  for (const name of secretNames.filter(name => name !== 'redis-acl')) {
    expectedMounts.push({ source: fixture.secrets[name], target: '/run/secrets/' + name, readOnly: true });
  }
  if (startupSuites.includes(suite)) {
    check(journal.startupToken, 'Missing local synthetic startup-token');
    expectedMounts.push({ source: journal.startupToken.source, target: storageSecretPath, readOnly: true });
  }
  if (usesAudit) expectedMounts.push({ source: join(state, 'audit'), target: '/audit', readOnly: false });
  const args = ['create', '--platform', 'linux/amd64', '--pull', 'never', '--init', '--name', runner,
    '--network', `${project}_data`,
    '--label', `${projectLabel}=${project}`,
    '--label', `${productLabel}=crm-core-v2`,
    '--label', `${installationLabel}=${options['installation-id']}`,
    '--label', `${runLabel}=${runId}`,
    ...variables.flatMap(value => ['--env', value]),
    ...expectedMounts.flatMap(mount => bind(mount.source, mount.target, mount.readOnly)), image, ...command];
  journal.runner = await docker(args);
  let [created] = await dockerJson('container', 'inspect', journal.runner);
  checkEqual(created?.Id, journal.runner, 'Runner Inspect ID differs from created container');
  checkEqual(containerRunning(created, 'Test Runner'), false, 'Test Runner is already running');
  assertOwner(created.Config.Labels, runner);
  checkEqual(created.Config.Labels[runLabel], runId, 'Unexpected runner label');
  assertImage(created, fixture.appImage, 'Local test image changed during runner creation');
  if (usesCaddy) {
    requireNotInterrupted();
    await docker(['network', 'connect', project + '_edge', journal.runner]);
    [created] = await dockerJson('container', 'inspect', journal.runner);
    checkEqual(created?.Id, journal.runner, 'Runner Inspect ID differs from created container');
    checkEqual(containerRunning(created, 'Test Runner'), false, 'Test Runner is already running');
    assertOwner(created.Config.Labels, runner);
    checkEqual(created.Config.Labels[runLabel], runId, 'Unexpected runner label');
    assertImage(created, fixture.appImage, 'Local test image changed during runner creation');
  }
  const runnerNetworks = usesCaddy ? [project + '_data', project + '_edge'] : [project + '_data'];
  checkDeepEqual(Object.keys(created.NetworkSettings.Networks).sort(), runnerNetworks, 'Unexpected Runner network attachments');
  checkEqual(created.HostConfig.NetworkMode, project + '_data', 'Unexpected Runner HostConfig.NetworkMode');
  await assertRunnerStorageIsolation(created, fixture, state, suite, command, variables, journal.startupToken, expectedMounts);
  requireNotInterrupted();
  console.log('Running Runner suite: ' + suite);
  const attached = docker(['start', '--attach', journal.runner], { capture: false });
  journal.attached = { completion: attached.then(() => ({}), error => ({ error })) };
  if (suite === 'recovery') {
    const marker = join(state, 'audit', 'recovery');
    await waitMarker(marker, 'ready', journal.attached);
    requireNotInterrupted();
    // Record recovery responsibility before attempting to stop either service.
    journal.restore = ['postgres', 'redis'].map(service => fixture.running[service].Id);
    await writeFile(join(state, 'audit', 'services.json'), JSON.stringify(journal.restore), { flag: 'wx' });
    requireNotInterrupted();
    await docker(['stop', ...journal.restore]);
    await waitMarker(marker, 'offline', journal.attached);
    await restore(journal.restore);
    await waitMarker(marker, 'recovered', journal.attached);
  }
  await waitAttached(journal.attached);
  console.log('Runner suite passed: ' + suite);
  await removeRunner(journal.runner);
  journal.runner = undefined;
  journal.attached = undefined;
}

async function runSuite(fixture, state, journal) {
  if (options.suite === 'browser') return runBrowser('http://127.0.0.1:' + appLoopbackPort(fixture), journal);
  if (startupSuites.includes(options.suite)) journal.startupToken = await createStartupToken(state);
  await runContainerSuite(options.suite, fixture, state, journal);
}

async function restore(ids) {
  const results = await Promise.allSettled(ids.map(async id => {
    const [container] = await dockerJson('container', 'inspect', id);
    assertOwner(container.Config.Labels, 'Recovery service');
    if (!containerRunning(container, 'Recovery service')) await docker(['start', id]);
  }));
  const errors = results.filter(result => result.status === 'rejected').map(result => result.reason);
  if (errors.length) throw new AggregateError(errors, 'Failed to restore the test services');
}

async function removeRunner(id) {
  const [container] = await dockerJson('container', 'inspect', id);
  assertOwner(container.Config.Labels, 'Test Runner');
  checkEqual(container.Config.Labels[runLabel], runId, 'Runner belongs to another invocation');
  if (containerRunning(container, 'Test Runner')) await docker(['stop', '--time', '25', id]);
  await docker(['container', 'rm', id]);
}

async function main() {
  readOptions();
  const [context] = await dockerJson('context', 'inspect', options.context);
  const endpoint = context?.Endpoints?.docker?.Host;
  check(typeof endpoint === 'string' && /^\S+$/.test(endpoint)
    && (/^unix:\/\/\/(?!\/).+/.test(endpoint) || /^npipe:\/\/(?:\/\/)?\.\/pipe\/[^/\\]+$/i.test(endpoint)),
  'Expected a local Docker Unix socket or named pipe');
  const engineSocket = endpoint.startsWith('unix://') ? endpoint.slice('unix://'.length) : undefined;
  const engine = await docker(['info', '--format', '{{.ID}}/{{.OSType}}']);
  checkMatch(engine, /^[a-z0-9:-]+\/linux$/i, 'Expected a local Linux Docker engine');
  const key = createHash('sha256').update(engine).digest('hex').slice(0, 20);
  const state = join(tmpdir(), `${project}-${key}`);
  await mkdir(state, { mode: 0o700 }).catch(error => {
    if (error.code === 'EEXIST') throw new RunnerError('Test project is locked or previous Runner state needs review');
    throw error;
  });
  const journal = { restore: [] };
  const failures = [];
  const cleanup = [];
  const attempt = async operation => {
    try { await operation(); } catch (error) { cleanup.push(error); }
  };
  let before;
  const signals = ['SIGINT', 'SIGTERM'];
  const stop = signal => interrupt.abort(new RunnerError(`Test run interrupted by ${signal}`));
  for (const signal of signals) process.on(signal, stop);
  try {
    await mkdir(join(state, 'audit'), { mode: 0o700 });
    await writeFile(join(state, 'owner.json'), JSON.stringify({
      pid: process.pid, runId, context: options.context, installationId: options['installation-id'], suite: options.suite,
    }), { flag: 'wx' });
    before = await inventory();
    logInventory('before', before);
    const versions = await docker(['version', '--format', '{{.Client.APIVersion}} {{.Server.APIVersion}}']);
    const platformInspect = versions.split(/\s+/).every(version => {
      const [major, minor] = version.split('.').map(Number);
      return major > 1 || (major === 1 && minor >= 49);
    });
    const fixture = await preflight(before, platformInspect, engineSocket);
    await runSuite(fixture, state, journal);
  } catch (error) {
    failures.push(error);
  } finally {
    await attempt(() => restore(journal.restore));
    if (journal.browser && journal.browser.exitCode === null && journal.browser.signalCode === null) journal.browser.kill();
    if (journal.runner) await attempt(() => removeRunner(journal.runner));
    if (journal.attached) {
      await attempt(async () => {
        const result = await Promise.race([journal.attached.completion, delay(30_000, null, { ref: false })]);
        check(result, 'Runner process did not exit during cleanup');
        if (result.error && !failures.includes(result.error)) failures.push(result.error);
      });
    }
    await attempt(async () => {
      const after = await inventory();
      logInventory('after', after);
      if (before) checkDeepEqual(after, before, 'Docker inventory changed during the test run');
    });
    if (interrupt.signal.aborted && !failures.includes(interrupt.signal.reason)) failures.push(interrupt.signal.reason);
    if (!cleanup.length) {
      await attempt(async () => {
        for (const [directory, names] of [
          [join(state, 'audit'), ['recovery', 'services.json']],
          [state, ['startup-token', 'owner.json']],
        ]) {
          for (const name of names) {
            await unlink(join(directory, name)).catch(error => { if (error.code !== 'ENOENT') throw error; });
          }
        }
        await rmdir(join(state, 'audit')).catch(error => { if (error.code !== 'ENOENT') throw error; });
        await rmdir(state);
      });
    }
    for (const signal of signals) process.off(signal, stop);
  }
  if (cleanup.length) console.error('Review local Runner state before retrying');
  const errors = [...failures, ...cleanup];
  if (errors.length === 1) throw errors[0];
  if (errors.length) throw new AggregateError(errors, 'Docker tests or cleanup failed');
}

try {
  await main();
} catch (error) {
  reportError(error);
  process.exitCode = 1;
}
