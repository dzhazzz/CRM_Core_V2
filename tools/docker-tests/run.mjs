import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { mkdir, readFile, realpath, rmdir, stat, unlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, relative, resolve, sep } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';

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
const { values: options } = parseArgs({ options: {
  context: { type: 'string' },
  'installation-id': { type: 'string' },
  proxy: { type: 'string', default: 'external-proxy' },
  suite: { type: 'string', default: 'frontend' },
  'allow-interruption': { type: 'boolean' },
} });

assert.ok(options.context, 'Provide the local Docker context with --context');
assert.match(options['installation-id'] ?? '', uuidV4, 'Provide the expected test UUIDv4 with --installation-id');
assert.ok(['external-proxy', 'caddy'].includes(options.proxy), 'Unknown proxy mode');
assert.ok(['frontend', 'browser', 'connections', 'schema', 'setup', 'auth', 'recovery'].includes(options.suite), 'Unknown test suite');
if (options.suite === 'recovery') assert.ok(options['allow-interruption'], 'Recovery requires explicit --allow-interruption');
if (options.suite === 'browser') assert.equal(options.proxy, 'external-proxy', 'Browser suite uses the published test loopback port');

const env = Object.fromEntries(Object.entries(process.env).filter(([key]) =>
  !/^(?:CRM_|POSTGRES_|REDIS_|CADDY_|COMPOSE_|DOCKER_HOST$|DOCKER_CONTEXT$)/i.test(key)));
const compose = ['compose', '-p', project, '--env-file', join(deploy, '.env.test'),
  '-f', join(deploy, 'compose.yaml'), '-f', join(deploy, `compose.${options.proxy}.yaml`)];
const runId = randomUUID();
const interrupt = new AbortController();

function execute(file, args, { output = false, variables = env } = {}) {
  const child = spawn(file, args, { cwd: root, env: variables, stdio: ['ignore', output ? 'inherit' : 'pipe', 'inherit'] });
  let stdout = '';
  child.stdout?.setEncoding('utf8').on('data', chunk => { stdout += chunk; });
  const done = new Promise((resolve, reject) => {
    child.once('error', reject);
    child.once('close', (code, signal) => {
      if (code === 0) resolve(stdout.trim());
      else reject(new Error(`${file} ${args.slice(0, file === 'docker' ? 3 : 1).join(' ')} failed (${signal ?? code})`));
    });
  });
  return { child, done };
}

function docker(args, executionOptions) {
  return execute('docker', ['--context', options.context, ...args], executionOptions).done;
}

async function dockerJson(...args) {
  return JSON.parse(await docker(args));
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
    const result = await docker(args);
    return [kind, kind === 'projects' ? JSON.parse(result).map(row => row.Name).sort() : result.split('\n').filter(Boolean).sort()];
  })));
}

function assertOwner(labels, name) {
  assert.ok(labels?.[projectLabel] === project && labels?.[productLabel] === 'crm-core-v2'
    && labels?.[installationLabel] === options['installation-id'], `Ownership labels do not match for ${name}`);
}

function assertConfiguredOwner(labels, name) {
  assert.ok(labels?.[productLabel] === 'crm-core-v2'
    && labels?.[installationLabel] === options['installation-id'], `Configured installation ID does not match for ${name}`);
}

async function inspectImage(tag, platformInspect) {
  const [reference] = await dockerJson('image', 'inspect', tag);
  const [result] = platformInspect
    ? await dockerJson('image', 'inspect', '--platform', 'linux/amd64', tag)
    : [reference];
  assert.ok(result.Os === 'linux' && result.Architecture === 'amd64', `Expected a Linux amd64 image for ${tag}`);
  if (tag === image) {
    assert.equal(result.Config.WorkingDir, '/app', 'Unexpected CRM image working directory');
    assert.deepEqual(result.Config.Entrypoint, ['node'], 'Unexpected CRM image entrypoint');
    assert.deepEqual(Object.keys(result.Config.Volumes ?? {}), [], 'CRM runner image would create anonymous volumes');
  }
  return { id: reference.Id, manifest: platformInspect ? result.Descriptor?.digest : undefined };
}

function assertImage(container, expected, message) {
  assert.equal(container.Image, expected.id, message);
  if (expected.manifest && container.ImageManifestDescriptor) {
    assert.equal(container.ImageManifestDescriptor.digest, expected.manifest, message);
  }
}

async function secretPaths(config) {
  const secretRoot = join(deploy, 'secrets', 'test');
  const canonical = await realpath(secretRoot);
  assert.equal(canonical, await realpath(join(deploy, 'secrets')) + sep + 'test', 'Test secret directory must not redirect outside itself');
  const entries = await Promise.all(secretNames.map(async name => {
    const file = await realpath(config.secrets?.[name]?.file ?? '');
    const path = relative(canonical, file);
    assert.ok(path && !path.startsWith(`..${sep}`) && path !== '..' && resolve(canonical, path) === file
      && (await stat(file)).isFile(), `Expected a separate test secret file for ${name}`);
    return [name, file];
  }));
  assert.equal(new Set(entries.map(([, file]) => file)).size, secretNames.length, 'Test secret paths must be distinct');
  return Object.fromEntries(entries);
}

function containerEnv(container) {
  return Object.fromEntries(container.Config.Env.map(entry => {
    const separator = entry.indexOf('=');
    return [entry.slice(0, separator), entry.slice(separator + 1)];
  }));
}

function assertSecretMount(container, secret, source) {
  const mount = container.Mounts.find(item => item.Destination === `/run/secrets/${secret}`);
  assert.ok(mount?.Type === 'bind' && mount.RW === false, `Missing read-only secret mount for ${secret}`);
  let actual = mount.Source;
  if (process.platform === 'win32') {
    actual = actual.replace(/^\/(?:run\/desktop\/mnt\/host|host_mnt|mnt)\/([a-z])\//i, '$1:/');
    assert.equal(resolve(actual).toLowerCase(), source.toLowerCase(), `Unexpected source for ${secret}`);
  } else {
    assert.equal(actual, source, `Unexpected source for ${secret}`);
  }
}

async function preflight(before, platformInspect) {
  assert.ok(!before.containers.some(row => row.split(' ')[1] === runner), `Previous runner exists: ${runner}`);
  const config = await dockerJson(...compose, 'config', '--format', 'json');
  assert.equal(config.name, project);
  assert.equal(config.services.app.image, image);
  const app = config.services.app.environment;
  for (const [key, value] of Object.entries({
    CRM_PG_HOST: 'postgres', CRM_PG_PORT: '5432', CRM_PG_USER: 'crm_app',
    CRM_REDIS_HOST: 'redis', CRM_REDIS_PORT: '6379', CRM_REDIS_USER: 'crm-app',
    CRM_PG_PASSWORD_FILE: '/run/secrets/crm-postgres-password',
    CRM_REDIS_PASSWORD_FILE: '/run/secrets/crm-redis-password',
  })) assert.equal(app[key], value, `Unexpected test connection setting ${key}`);
  assert.ok(app.CRM_PG_DATABASE && !['postgres', 'template0', 'template1', 'crm_test_bootstrap', 'crm_test_template'].includes(app.CRM_PG_DATABASE),
    'Use an application database separate from the maintenance database and templates');

  const secrets = await secretPaths(config);
  const services = options.proxy === 'caddy' ? ['app', 'caddy', 'postgres', 'redis'] : ['app', 'postgres', 'redis'];
  const ids = await docker([...compose, 'ps', '-a', '-q']);
  assert.ok(ids, 'Prepare and start the approved test project first');
  const containers = await dockerJson('container', 'inspect', ...ids.split(/\s+/));
  const running = {};
  const appImage = await inspectImage(image, platformInspect);
  for (const container of containers) {
    const service = container.Config.Labels?.['com.docker.compose.service'];
    assert.ok(services.includes(service) && !running[service] && container.State.Running
      && container.Config.Labels['com.docker.compose.oneoff']?.toLowerCase() === 'false',
    'Expected exactly one running Compose container per selected service');
    assertOwner(container.Config.Labels, service);
    assertConfiguredOwner(config.services[service].labels, service);
    const expectedImage = service === 'app' ? appImage : await inspectImage(config.services[service].image, platformInspect);
    assertImage(container, expectedImage, `Container image differs for ${service}`);
    const expectedNetworks = Object.keys(config.services[service].networks).map(key => `${project}_${key}`).sort();
    assert.deepEqual(Object.keys(container.NetworkSettings.Networks).sort(), expectedNetworks, `Unexpected networks for ${service}`);
    for (const network of Object.values(container.NetworkSettings.Networks)) {
      assert.ok(network.Aliases?.includes(service), `Missing service alias for ${service}`);
      assert.ok(network.Aliases.every(alias => alias === service || !services.includes(alias)),
        `Conflicting service alias for ${service}`);
    }
    assert.ok(!container.HostConfig.Privileged && !container.HostConfig.NetworkMode.startsWith('host')
      && container.HostConfig.PidMode !== 'host' && container.HostConfig.IpcMode !== 'host'
      && !container.Mounts.some(mount => /docker\.sock|docker_engine/i.test(`${mount.Source} ${mount.Destination}`)),
    `Unsupported Docker privileges for ${service}`);
    running[service] = container;
  }
  assert.deepEqual(Object.keys(running).sort(), services, 'Test stack is incomplete');
  for (const [key, setting] of Object.entries(config.networks)) {
    assertConfiguredOwner(setting.labels, key);
    assert.equal(setting.name, `${project}_${key}`);
    const [live] = await dockerJson('network', 'inspect', setting.name);
    assertOwner(live.Labels, setting.name);
    assert.equal(live.Driver, 'bridge');
    assert.equal(live.Internal, key === 'data');
    assert.deepEqual(Object.keys(live.Containers ?? {}).sort(), containers
      .filter(container => container.NetworkSettings.Networks[setting.name]).map(container => container.Id).sort(),
    `Unexpected attachment on ${setting.name}`);
  }
  for (const [key, setting] of Object.entries(config.volumes)) {
    assertConfiguredOwner(setting.labels, key);
    assert.equal(setting.name, `${project}_${key}`);
    const [live] = await dockerJson('volume', 'inspect', setting.name);
    assertOwner(live.Labels, setting.name);
  }
  assert.ok(running.postgres.Mounts.some(mount => mount.Type === 'volume'
    && mount.Name === `${project}_postgres-data` && mount.Destination === '/var/lib/postgresql/data'),
  'PostgreSQL does not mount the test data volume');
  for (const service of ['postgres', 'redis']) {
    assert.equal(Object.keys(running[service].HostConfig.PortBindings ?? {}).length, 0, `Unexpected published port on ${service}`);
  }
  assertSecretMount(running.postgres, 'postgres-bootstrap-password', secrets['postgres-bootstrap-password']);
  assertSecretMount(running.redis, 'redis-acl', secrets['redis-acl']);
  for (const name of ['crm-postgres-password', 'crm-redis-password']) assertSecretMount(running.app, name, secrets[name]);
  if (options.proxy === 'caddy') {
    for (const [key, target] of [['caddy-data', '/data'], ['caddy-config', '/config']]) {
      assert.ok(running.caddy.Mounts.some(mount => mount.Type === 'volume'
        && mount.Name === `${project}_${key}` && mount.Destination === target), `Unexpected Caddy mount on ${target}`);
    }
    if (options.suite === 'frontend') {
      assert.equal(config.services.caddy.environment.CRM_DOMAIN, 'http://caddy', 'Use CRM_DOMAIN=http://caddy for the local Caddy HTTP suite');
      assert.equal(containerEnv(running.caddy).CRM_DOMAIN, 'http://caddy', 'Running Caddy does not use the test HTTP host');
    }
  }
  assert.equal(containerEnv(running.postgres).POSTGRES_DB, app.CRM_PG_DATABASE, 'PostgreSQL database setting differs');
  const actualApp = containerEnv(running.app);
  assert.equal(actualApp.CRM_PUBLIC_ORIGIN, app.CRM_PUBLIC_ORIGIN, 'Running app origin differs');
  for (const key of Object.keys(app).filter(key => /^CRM_(PG|REDIS)_/.test(key))) {
    assert.equal(actualApp[key], app[key], `Running app configuration differs for ${key}`);
  }
  console.log(`Verified ${project}, ${options.proxy}, image ${appImage.id}`);
  return { running, secrets, database: app.CRM_PG_DATABASE, publicOrigin: app.CRM_PUBLIC_ORIGIN, appImage,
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
    if (completed) throw new Error(`Runner exited before recovery marker ${expected}`, { cause: completed.error });
  }
  throw new Error(`Timed out waiting for recovery marker ${expected}`);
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
  assert.ok(!source.includes(','), 'Bind sources must not contain commas');
  return ['--mount', `type=bind,source=${source},target=${target}${readonly ? ',readonly' : ''}`];
}

async function runSuite(fixture, state, journal) {
  requireNotInterrupted();
  if (options.suite === 'browser') {
    const ports = fixture.running.app.NetworkSettings.Ports['3000/tcp'];
    assert.ok(ports?.length === 1 && ports[0].HostIp === '127.0.0.1'
      && fixture.appPorts?.length === 1 && fixture.appPorts[0].host_ip === ports[0].HostIp
      && String(fixture.appPorts[0].published) === ports[0].HostPort && /^\d+$/.test(ports[0].HostPort),
      'Expect a single test app port published on loopback');
    const cli = join(root, 'node_modules', '@playwright', 'test', 'cli.js');
    assert.ok((await stat(cli)).isFile(), 'Prepare the locked Playwright dependencies and browsers on the test host');
    const { child, done } = execute(process.execPath, [cli, 'test', '--config', 'frontend/playwright.config.mjs'], {
      output: true,
      variables: { ...env, CRM_TEST_BASE_URL: `http://127.0.0.1:${ports[0].HostPort}` },
    });
    journal.browser = child;
    journal.attached = { completion: done.then(() => ({}), error => ({ error })) };
    return waitAttached(journal.attached);
  }

  const args = ['create', '--platform', 'linux/amd64', '--pull', 'never', '--init', '--name', runner,
    '--network', `${project}_data`,
    '--label', `${projectLabel}=${project}`,
    '--label', `${productLabel}=crm-core-v2`,
    '--label', `${installationLabel}=${options['installation-id']}`,
    '--label', `${runLabel}=${runId}`,
    '--env', `CRM_PG_DATABASE=${fixture.database}`,
    '--env', `CRM_PUBLIC_ORIGIN=${fixture.publicOrigin}`,
    '--env', `CRM_TEST_BASE_URL=${options.proxy === 'caddy' ? 'http://caddy' : 'http://app:3000'}`,
    ...bind(join(root, 'backend', 'test'), '/app/backend/test'),
    ...bind(join(root, 'frontend', 'test'), '/app/frontend/test'),
    ...bind(fileURLToPath(new URL('./inside.mjs', import.meta.url)), '/app/docker-test-inside.mjs')];
  for (const name of secretNames.filter(name => name !== 'redis-acl')) args.push(...bind(fixture.secrets[name], `/run/secrets/${name}`));
  if (options.suite === 'recovery') args.push(...bind(state, '/audit', false));
  args.push(image, '/app/docker-test-inside.mjs', options.suite);
  journal.runner = await docker(args);
  const [created] = await dockerJson('container', 'inspect', journal.runner);
  assertOwner(created.Config.Labels, runner);
  assert.equal(created.Config.Labels[runLabel], runId, 'Unexpected runner label');
  assertImage(created, fixture.appImage, 'Local test image changed during runner creation');
  if (options.suite === 'frontend' && options.proxy === 'caddy') {
    await docker(['network', 'connect', `${project}_edge`, journal.runner]);
  }
  requireNotInterrupted();
  const attached = docker(['start', '--attach', journal.runner], { output: true });
  journal.attached = { completion: attached.then(() => ({}), error => ({ error })) };
  if (options.suite === 'recovery') {
    const marker = join(state, 'recovery');
    await waitMarker(marker, 'ready', journal.attached);
    requireNotInterrupted();
    // Record recovery responsibility before attempting to stop either service.
    journal.restore = ['postgres', 'redis'].map(service => fixture.running[service].Id);
    await writeFile(join(state, 'services.json'), JSON.stringify(journal.restore), { flag: 'wx' });
    requireNotInterrupted();
    await docker(['stop', ...journal.restore]);
    await waitMarker(marker, 'offline', journal.attached);
    await restore(journal.restore);
    await waitMarker(marker, 'recovered', journal.attached);
  }
  await waitAttached(journal.attached);
}

async function restore(ids) {
  const results = await Promise.allSettled(ids.map(async id => {
    const [container] = await dockerJson('container', 'inspect', id);
    assertOwner(container.Config.Labels, container.Name);
    if (!container.State.Running) await docker(['start', id]);
  }));
  const errors = results.filter(result => result.status === 'rejected').map(result => result.reason);
  if (errors.length) throw new AggregateError(errors, 'Failed to restore the test services');
}

async function removeRunner(id) {
  const [container] = await dockerJson('container', 'inspect', id);
  assertOwner(container.Config.Labels, container.Name);
  assert.equal(container.Config.Labels[runLabel], runId, 'Runner belongs to another invocation');
  if (container.State.Running) await docker(['stop', '--time', '25', id]);
  await docker(['container', 'rm', id]);
}

async function main() {
  const [context] = await dockerJson('context', 'inspect', options.context);
  assert.match(context.Endpoints.docker.Host, /^(?:unix|npipe):\/\//, 'Use a local Docker socket or named pipe');
  const engine = await docker(['info', '--format', '{{.ID}}/{{.OSType}}']);
  assert.match(engine, /^[a-z0-9:-]+\/linux$/i, 'Expected a local Linux Docker engine');
  const key = createHash('sha256').update(engine).digest('hex').slice(0, 20);
  const state = join(tmpdir(), `${project}-${key}`);
  await mkdir(state).catch(error => {
    if (error.code === 'EEXIST') throw new Error(`Test project is locked or a previous run needs review: ${state}`);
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
  const stop = signal => interrupt.abort(new Error(`Test run interrupted by ${signal}`));
  for (const signal of signals) process.on(signal, stop);
  try {
    await writeFile(join(state, 'owner.json'), JSON.stringify({
      pid: process.pid, runId, context: options.context, installationId: options['installation-id'], suite: options.suite,
    }), { flag: 'wx' });
    before = await inventory();
    console.log('Docker before:', JSON.stringify(before));
    const versions = await docker(['version', '--format', '{{.Client.APIVersion}} {{.Server.APIVersion}}']);
    const platformInspect = versions.split(/\s+/).every(version => {
      const [major, minor] = version.split('.').map(Number);
      return major > 1 || (major === 1 && minor >= 49);
    });
    const fixture = await preflight(before, platformInspect);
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
        assert.ok(result, 'Runner process did not exit during cleanup');
        if (result.error && !failures.includes(result.error)) failures.push(result.error);
      });
    }
    await attempt(async () => {
      const after = await inventory();
      console.log('Docker after:', JSON.stringify(after));
      if (before) assert.deepEqual(after, before, 'Docker inventory changed during the test run');
    });
    if (interrupt.signal.aborted && !failures.includes(interrupt.signal.reason)) failures.push(interrupt.signal.reason);
    if (!cleanup.length) {
      await attempt(async () => {
        for (const name of ['recovery', 'services.json', 'owner.json']) {
          await unlink(join(state, name)).catch(error => { if (error.code !== 'ENOENT') throw error; });
        }
        await rmdir(state);
      });
    }
    for (const signal of signals) process.off(signal, stop);
  }
  if (cleanup.length) console.error(`Review test state at ${state}`);
  const errors = [...failures, ...cleanup];
  if (errors.length === 1) throw errors[0];
  if (errors.length) throw new AggregateError(errors, 'Docker tests or cleanup failed');
}

try {
  await main();
} catch (error) {
  console.error(error);
  process.exitCode = 1;
}
