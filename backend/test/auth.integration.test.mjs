import assert from 'node:assert/strict';
import { createHash, createHmac, randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { request } from 'node:http';
import test from 'node:test';
import pg from 'pg';

const base = process.env.CRM_TEST_AUTH_URL;
const origin = process.env.CRM_PUBLIC_ORIGIN;
const path = '/api/v1/auth';
const json = { 'content-type': 'application/json', 'x-crm-auth': '1' };
const login = 'auth-fixture-admin';
const missing = 'auth-fixture-missing';
const disabled = 'auth-fixture-disabled';

async function error(response, status, code) {
  assert.equal(response.status, status);
  assert.equal(response.headers.get('cache-control'), 'no-store');
  assert.equal(response.headers.get('set-cookie'), null);
  assert.equal(response.headers.get('access-control-allow-origin'), null);
  assert.deepEqual(await response.json(), { error: { code } });
  return response;
}

async function loginResult(response) {
  assert.equal(response.status, 200);
  assert.equal(response.headers.get('cache-control'), 'no-store');
  const cookie = response.headers.get('set-cookie');
  assert.match(cookie, /^__Host-crm_session=[A-Za-z0-9_-]{43}; Path=\/; HttpOnly; Secure; SameSite=Lax; Max-Age=28800$/);
  const pair = cookie.split(';', 1)[0];
  const secret = Buffer.from(pair.slice(pair.indexOf('=') + 1), 'base64url');
  const session = await response.json();
  assert.deepEqual(Object.keys(session).sort(), ['csrfToken', 'expiresAt', 'user']);
  assert.deepEqual(Object.keys(session.user).sort(), ['displayName', 'id', 'login']);
  assert.equal(session.csrfToken, createHmac('sha256', secret).update('crm-auth-csrf-v1').digest('base64url'));
  const lifetime = Date.parse(session.expiresAt) - Date.now();
  assert.ok(lifetime > 28_790_000 && lifetime <= 28_800_000);
  return { pair, session, digest: createHash('sha256').update(secret).digest() };
}

function incompleteLogin(payload) {
  return new Promise((resolve, reject) => {
    const req = request(base + path + '/login', {
      method: 'POST', headers: { origin, ...json, 'content-length': Buffer.byteLength(payload) + 1 },
    }, (response) => {
      const chunks = [];
      response.on('data', chunk => chunks.push(chunk));
      response.on('end', () => {
        req.destroy();
        resolve(new Response(Buffer.concat(chunks), { status: response.statusCode, headers: response.headers }));
      });
      response.on('error', reject);
    });
    req.once('error', reject);
    req.setTimeout(8_000, () => req.destroy(new Error('Login body deadline was not applied')));
    req.write(payload);
  });
}

test('Auth API with the real Nest application and PostgreSQL schema 2', { skip: !base, timeout: 35_000 }, async (t) => {
  const seed = (await readFile(process.env.CRM_TEST_SETUP_REQUEST_SECRET_FILE, 'utf8')).trim();
  const password = ` ${seed} e\u0301 `;
  const admin = new pg.Client({
    host: process.env.CRM_PG_HOST, port: Number(process.env.CRM_PG_PORT ?? 5432),
    database: process.env.CRM_PG_DATABASE, user: 'postgres',
    password: (await readFile(process.env.CRM_TEST_SETUP_ADMIN_FILE, 'utf8')).trim(),
  });
  await admin.connect();
  t.after(() => admin.end());
  assert.deepEqual((await admin.query('SELECT completed_at FROM crm.installation_state WHERE id=1')).rows, [{ completed_at: null }]);
  const credentials = { login, password };
  const loginRequest = (input = credentials, headers = { origin, ...json }) => fetch(base + path + '/login', {
    method: 'POST', headers, body: typeof input === 'string' ? input : JSON.stringify(input),
  });
  const sessionRequest = (cookie) => fetch(base + path + '/session', { headers: { cookie } });
  const logout = (cookie, token, requestOrigin = origin) => fetch(base + path + '/logout', {
    method: 'POST', headers: { origin: requestOrigin, cookie, 'x-crm-csrf': token },
  });

  await error(await loginRequest({ login: missing, password }), 409, 'setup_required');
  const setup = await fetch(base + '/api/v1/initial-setup/complete', {
    method: 'POST', headers: { 'content-type': 'application/json', 'x-crm-setup': '1' },
    body: JSON.stringify({ ...credentials, displayName: 'Auth Test', companyName: 'Auth Test',
      language: 'ru', baseCurrency: 'EUR', timeZone: 'UTC' }),
  });
  assert.equal(setup.status, 200);
  assert.equal(setup.headers.get('set-cookie'), null);
  assert.deepEqual(await setup.json(), { completed: true });
  assert.equal((await admin.query('SELECT count(*)::int AS total FROM crm.auth_sessions')).rows[0].total, 0);
  const disabledId = randomUUID();
  await admin.query(`INSERT INTO crm.users (id, login, display_name, password_hash, status)
    SELECT $1, $2, 'Disabled fixture', password_hash, 'disabled' FROM crm.users WHERE login=$3`, [disabledId, disabled, login]);

  for (const headers of [{ ...json }, { ...json, origin: 'null' }, { ...json, origin: 'https://other.example.test',
    'x-forwarded-host': new URL(origin).host, 'x-forwarded-proto': 'https' },
  { ...json, origin, 'sec-fetch-site': 'same-site' }, { origin, 'content-type': 'application/json' }]) {
    await error(await loginRequest(credentials, headers), 403, 'request_rejected');
  }
  await error(await loginRequest(credentials, { ...json, origin, 'content-encoding': 'gzip' }), 415, 'unsupported_media_type');
  await error(await loginRequest('{"login":"auth-fixture-admin","lo\\u0067in":"other","password":"synthetic password"}'), 400, 'invalid_request');
  await error(await loginRequest('{}'.padEnd(4096)), 400, 'invalid_request');
  await error(await loginRequest('{}'.padEnd(4097)), 413, 'payload_too_large');
  const streamed = await fetch(base + path + '/login', {
    method: 'POST', headers: { origin, ...json }, duplex: 'half',
    body: (async function* () { yield '{}'; yield ' '.repeat(4095); })(),
  });
  await error(streamed, 413, 'payload_too_large');
  await error(await incompleteLogin('{}'), 400, 'invalid_request');
  for (const input of [{ login, password: ' deliberate wrong input ' }, { login: missing, password }, { login: disabled, password }]) {
    await error(await loginRequest(input), 401, 'invalid_credentials');
  }

  const first = await loginResult(await loginRequest());
  assert.equal(first.session.user.login, login);
  assert.equal(first.session.user.displayName, 'Auth Test');
  assert.deepEqual(await (await sessionRequest(first.pair)).json(), first.session);
  await error(await sessionRequest(`${first.pair}; ${first.pair}`), 401, 'session_required');
  const second = await loginResult(await loginRequest({ login, password: password.normalize('NFC') }));
  await error(await sessionRequest(first.pair), 401, 'session_required');
  const active = await admin.query('SELECT token_digest FROM crm.auth_sessions WHERE user_id=$1', [first.session.user.id]);
  assert.deepEqual(active.rows, [{ token_digest: second.digest }]);
  await error(await logout(second.pair, first.session.csrfToken), 403, 'csrf_invalid');
  await error(await logout(second.pair, second.session.csrfToken, 'https://other.example.test'), 403, 'request_rejected');
  assert.deepEqual(await (await sessionRequest(second.pair)).json(), second.session);
  await admin.query('REVOKE SELECT ON crm.auth_sessions FROM crm_app');
  try {
    await error(await sessionRequest(second.pair), 503, 'auth_unavailable');
  } finally {
    await admin.query('GRANT SELECT ON crm.auth_sessions TO crm_app');
  }

  await admin.query("UPDATE crm.users SET status='disabled' WHERE id=$1", [second.session.user.id]);
  await error(await sessionRequest(second.pair), 401, 'session_required');
  await admin.query("UPDATE crm.users SET status='active', auth_version=auth_version+1 WHERE id=$1", [second.session.user.id]);
  await error(await sessionRequest(second.pair), 401, 'session_required');

  const third = await loginResult(await loginRequest());
  await admin.query('UPDATE crm.auth_sessions SET expires_at=clock_timestamp() WHERE user_id=$1', [third.session.user.id]);
  await error(await sessionRequest(third.pair), 401, 'session_required');
  const fourth = await loginResult(await loginRequest());
  const loggedOut = await logout(fourth.pair, fourth.session.csrfToken);
  assert.equal(loggedOut.status, 204);
  assert.equal(await loggedOut.text(), '');
  assert.equal(loggedOut.headers.get('set-cookie'), '__Host-crm_session=; Path=/; HttpOnly; Secure; SameSite=Lax; Max-Age=0');
  await error(await sessionRequest(fourth.pair), 401, 'session_required');
  assert.equal((await admin.query('SELECT count(*)::int AS total FROM crm.auth_sessions')).rows[0].total, 0);
  const limited = await error(await loginRequest(), 429, 'rate_limited');
  assert.ok(Number(limited.headers.get('retry-after')) > 0);
  assert.deepEqual(await (await fetch(base + '/api/v1/initial-setup/status')).json(), { completed: true });
});
