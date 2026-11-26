import assert from 'node:assert/strict';
import { argon2 } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { request } from 'node:http';
import { setTimeout as delay } from 'node:timers/promises';
import test from 'node:test';
import { promisify } from 'node:util';
import pg from 'pg';

// A disposable, uninitialized 000002 database. The app may be reached through Caddy.
const enabled = Boolean(process.env.CRM_TEST_SETUP_URL);
const databaseOffline = process.env.CRM_TEST_SETUP_DATABASE_OFFLINE === '1';
const prefix = '/api/v1/initial-setup';
const headers = { 'content-type': 'application/json', 'x-crm-setup': '1' };
const derive = promisify(argon2);

function send(path, {
  method = 'GET', requestHeaders = {}, body, leaveOpen = false, allowEmpty = false, keepAlive = false,
  host = process.env.CRM_TEST_SETUP_URL,
} = {}) {
  const url = new URL(host);
  const origin = new Error(`Request ${method} ${path} via ${url.host}`);
  let req;
  const result = new Promise((resolve, reject) => {
    const rejectRequest = (error) => {
      error.cause ??= origin;
      reject(error);
    };
    req = request({
      hostname: url.hostname, port: url.port, path, method, headers: requestHeaders, agent: keepAlive ? undefined : false,
    }, (res) => {
      res.setEncoding('utf8');
      let text = '';
      res.on('data', (chunk) => { text += chunk; });
      res.once('error', rejectRequest);
      res.once('end', () => {
        try {
          const payload = allowEmpty && text === '' ? undefined : JSON.parse(text);
          resolve({ status: res.statusCode, headers: res.headers, payload });
        } catch {
          reject(new Error('Expected a JSON response'));
        }
      });
    });
    req.setTimeout(10000, () => req.destroy(new Error('HTTP test deadline')));
    req.once('error', rejectRequest);
    if (leaveOpen) {
      if (keepAlive) req.flushHeaders();
      req.write(body);
    } else req.end(body);
  });
  return { req, result };
}

async function verify(response, status, code) {
  const result = await response;
  assert.equal(result.status, status);
  assert.equal(result.headers['cache-control'], 'no-store');
  assert.equal(result.headers['set-cookie'], undefined);
  if (code) assert.equal(result.payload.error.code, code);
  return result;
}

async function verifyEntryPoints(direct, caddy, external, input, report) {
  const canonical = `${prefix}/complete`;
  const foreign = 'foreign.invalid';
  const results = {};
  for (const [entry, host] of Object.entries({ direct, caddy, external })) {
    const authority = new URL(host).host;
    const allowed = new URL(canonical, host).href;
    const outside = `http://${foreign}${canonical}`;
    const viaCaddy = entry === 'caddy';
    results[entry] = {};
    for (const [name, path, hostHeader, accepted, unmatched] of [
      ['canonical', canonical, authority, true],
      ['absolute', allowed, authority, viaCaddy],
      ['foreign authority', outside, foreign, false, viaCaddy],
      ['foreign authority with CRM Host', outside, authority, false, viaCaddy],
      ['CRM authority with foreign Host', allowed, foreign, viaCaddy],
      ['trailing slash', canonical + '/', authority, false],
      ['case', prefix + '/Complete', authority, false],
      ['encoded component', prefix + '/%63omplete', authority, false],
      ['encoded slash', canonical + '%2f', authority, false],
      ['query', canonical + '?unexpected=1', authority, false],
    ]) {
      const response = send(path, {
        method: 'POST', host, requestHeaders: { ...headers, host: hostHeader },
        body: JSON.stringify(accepted ? {} : input), allowEmpty: true,
      }).result;
      let result;
      if (unmatched) {
        result = await response;
        assert.equal(result.payload, undefined, 'Foreign authority must stay outside the CRM handler');
        assert.equal(result.headers['cache-control'], undefined);
      } else if (name.startsWith('encoded')) {
        result = await response;
        assert.equal(result.status, 404);
      } else {
        result = await verify(response, accepted ? 422 : 400, accepted ? 'validation_failed' : 'invalid_request');
      }
      results[entry][name] = [result.status, result.payload?.error?.code ?? (result.payload ? 'router' : 'empty')];
    }
  }
  report(JSON.stringify(results));
}

async function verifyNormalizedTransport(caddy, input) {
  const absolute = new URL(`${prefix}/complete`, caddy).href;
  const sendAbsolute = (body, requestHeaders = headers, leaveOpen = false) => send(absolute, {
    method: 'POST', host: caddy, body, requestHeaders, leaveOpen, keepAlive: true,
  });
  const valid = JSON.stringify(input);
  await verify(sendAbsolute(valid, { 'content-type': headers['content-type'] }).result, 403, 'setup_request_rejected');
  await verify(sendAbsolute(valid, { ...headers, 'x-crm-setup': '0' }).result, 403, 'setup_request_rejected');
  await verify(sendAbsolute(valid, { ...headers, 'content-type': 'text/plain' }).result, 415, 'unsupported_media_type');
  await verify(sendAbsolute(valid, { ...headers, 'content-encoding': 'gzip' }).result, 415, 'unsupported_media_type');
  await verify(sendAbsolute(valid, { ...headers, 'sec-fetch-site': 'cross-site' }).result, 403, 'setup_request_rejected');
  await verify(sendAbsolute(Buffer.from([0x22, 0xc3, 0x28, 0x22])).result, 400, 'invalid_json');
  await verify(sendAbsolute('{"login":"abc","lo\\u0067in":"def"}').result, 400, 'duplicate_field');
  await verify(sendAbsolute('{}' + ' '.repeat(8190)).result, 422, 'validation_failed');
  await verify(sendAbsolute('{}' + ' '.repeat(8191), {
    ...headers, 'transfer-encoding': 'chunked',
  }).result, 413, 'payload_too_large');

  const slow = sendAbsolute('{'.padEnd(6000), { ...headers, 'transfer-encoding': 'chunked' }, true);
  void slow.result.catch(() => undefined); // A failed assertion can close the pending request first.
  try {
    await delay(150);
    let busy;
    for (let attempt = 0; attempt < 40; attempt++) {
      const result = await sendAbsolute('{}').result;
      if (result.status === 429) { busy = result; break; }
      assert.equal(result.status, 422);
      await delay(25);
    }
    assert.ok(busy, 'Normalized request must hold the local slot');
    assert.deepEqual(busy.payload, { error: { code: 'setup_busy' } });
    assert.equal(busy.headers['retry-after'], '1');
    // The proxy can wait for the client stream to finish before sending the
    // response. Establish that the backend releases the slot while it is open.
    let released = false;
    for (let attempt = 0; attempt < 60; attempt++) {
      const result = await sendAbsolute('{}').result;
      if (result.status === 422) { released = true; break; }
      assert.equal(result.status, 429);
      await delay(100);
    }
    assert.ok(released, 'Body timeout must release the slot before the client finishes sending');
    slow.req.end('}');
    await verify(slow.result, 408, 'request_timeout');
  } finally {
    slow.req.destroy();
  }
  await verify(sendAbsolute('{}').result, 422, 'validation_failed');
  return sendAbsolute;
}

// Set CRM_TEST_SETUP_EXTERNAL_URL alongside the Caddy URL and direct URL
// to exercise absolute-form handling at all three entry points.
test('HTTP initial setup against PostgreSQL 17.12', { skip: !enabled || databaseOffline, timeout: 50000 }, async (t) => {
  const password = (await readFile(process.env.CRM_TEST_SETUP_REQUEST_SECRET_FILE, 'utf8')).trim();
  const admin = new pg.Client({
    host: process.env.CRM_PG_HOST, database: process.env.CRM_PG_DATABASE, user: 'postgres',
    password: (await readFile(process.env.CRM_TEST_SETUP_ADMIN_FILE, 'utf8')).trim(),
  });
  const input = {
    login: 'setup-test-admin', displayName: '  Admin  ', password: ` ${password} e\u0301 `, companyName: 'Example',
    language: 'ru', baseCurrency: 'EUR', timeZone: 'UTC',
  };
  const post = (payload, change = {}) => send(`${prefix}/complete`, {
    method: 'POST', body: JSON.stringify(payload), requestHeaders: headers, ...change,
  }).result;
  async function assertEmpty() {
    const { rows } = await admin.query(`SELECT (SELECT count(*) FROM crm.users)::int AS users,
      (SELECT count(*) FROM crm.company)::int AS company, (SELECT count(*) FROM crm.settings)::int AS settings,
      (SELECT completed_at FROM crm.installation_state WHERE id = 1) AS completed_at`);
    assert.deepEqual(rows, [{ users: 0, company: 0, settings: 0, completed_at: null }]);
  }
  const failures = [];
  try {
    await admin.connect();
    assert.deepEqual((await verify(send(`${prefix}/status`).result, 200)).payload, { completed: false });
    const { payload: options } = await verify(send(`${prefix}/options`).result, 200);
    assert.deepEqual(options.languages, ['ru']);
    assert.deepEqual(options.currencies, ['EUR', 'RUB', 'USD']);
    assert.ok(options.timeZones.includes('UTC'));
    assert.equal(new Set(options.timeZones).size, options.timeZones.length);
    const { rows: mismatches } = await admin.query(
      'SELECT unnest($1::text[]) AS name EXCEPT SELECT name FROM pg_timezone_names ORDER BY name', [options.timeZones]);
    assert.deepEqual(mismatches, [], 'Timezone identifiers differ between Node and PostgreSQL');

    await verify(post(input, { requestHeaders: { 'content-type': 'application/json' } }), 403, 'setup_request_rejected');
    await verify(post(input, { requestHeaders: { ...headers, 'sec-fetch-site': 'cross-site' } }), 403, 'setup_request_rejected');
    const preflight = await send(`${prefix}/complete`, { method: 'OPTIONS', requestHeaders: {
      Origin: 'https://foreign.example', 'access-control-request-method': 'POST',
      'access-control-request-headers': 'x-crm-setup',
    } }).result;
    assert.equal(preflight.headers['access-control-allow-origin'], undefined);
    for (const requestHeaders of [
      { ...headers, 'content-type': 'text/plain' },
      { ...headers, 'content-type': 'application/json; charset=iso-8859-1' },
      { ...headers, 'content-encoding': 'gzip' },
    ]) await verify(post(input, { requestHeaders }), 415, 'unsupported_media_type');
    await verify(post(input, { body: '{"login":"abc","lo\\u0067in":"def"}' }), 400, 'duplicate_field');
    await verify(post(input, { body: '{"login":' }), 400, 'invalid_json');
    await verify(post(input, { body: Buffer.from([0x22, 0xc3, 0x28, 0x22]) }), 400, 'invalid_json');
    await verify(post({ ...input, timeZone: '+03:00' }), 422, 'validation_failed');
    for (const size of [8192, 8193]) {
      const body = '{}'.padEnd(size);
      for (const framing of [{ 'content-length': size }, { 'transfer-encoding': 'chunked' }]) {
        await verify(post(input, { body, requestHeaders: { ...headers, ...framing } }),
          size === 8192 ? 422 : 413, size === 8192 ? 'validation_failed' : 'payload_too_large');
      }
    }
    for (const path of [
      `${prefix}/complete/`, `${prefix}/COMPLETE`, `${prefix}/%63omplete`,
      `${prefix}//complete`, `${prefix}/complete?mode=1`, `${prefix}/./complete`,
      `${prefix}/complete%2f`, '/API/v1/initial-setup/complete',
    ]) {
      for (const host of [process.env.CRM_TEST_SETUP_URL, process.env.CRM_TEST_SETUP_DIRECT_URL].filter(Boolean)) {
        const { status } = await send(path, { method: 'POST', host, requestHeaders: headers, body: JSON.stringify(input) }).result;
        assert.ok(status >= 400 && status < 500, `Alternate path responded with ${status}`);
      }
    }
    await assertEmpty();

    const direct = process.env.CRM_TEST_SETUP_DIRECT_URL ?? process.env.CRM_TEST_SETUP_URL;
    const external = process.env.CRM_TEST_SETUP_EXTERNAL_URL;
    let normalizedPost;
    if (external) {
      assert.ok(process.env.CRM_TEST_SETUP_DIRECT_URL, 'Provide a separate direct Backend URL');
      await verifyEntryPoints(direct, process.env.CRM_TEST_SETUP_URL, external, input, (message) => t.diagnostic(message));
      await assertEmpty();
      normalizedPost = await verifyNormalizedTransport(process.env.CRM_TEST_SETUP_URL, input);
      await assertEmpty();
    }
    // Malformed JSON on a controller alias still reaches the URL guard before parsing.
    for (const path of [
      `${prefix}/complete/`, `${prefix}/COMPLETE`, `${prefix}/complete?mode=1`,
      ...(process.env.CRM_TEST_SETUP_DIRECT_URL ? [new URL(`${prefix}/complete`, direct).href] : []),
    ]) {
      await verify(send(path, { method: 'POST', host: direct, requestHeaders: headers, body: '{' }).result,
        400, 'invalid_request');
    }
    const slow = send(`${prefix}/complete`, { method: 'POST', host: direct, requestHeaders: headers, body: '{', leaveOpen: true });
    try {
      await delay(100);
      let occupied = false;
      for (let count = 0; count < 40; count++) {
        const result = await post(input, { body: '{}' });
        if (result.status === 429) {
          assert.equal(result.headers['retry-after'], '1');
          occupied = true;
          break;
        }
        await delay(25);
      }
      assert.ok(occupied);
      await verify(slow.result, 408, 'request_timeout');
    } finally {
      slow.req.destroy();
    }
    await verify(post({}), 422, 'validation_failed');

    const partial = send(`${prefix}/complete`, { method: 'POST', host: direct, requestHeaders: headers, body: '{', leaveOpen: true });
    const partialClosed = partial.result.then(
      (result) => {
        assert.equal(result.status, 400);
        assert.deepEqual(result.payload, { error: { code: 'invalid_request' } });
      },
      (error) => assert.equal(error.code, 'ECONNRESET'),
    );
    try {
      await delay(100);
      let occupied = false;
      for (let count = 0; count < 40 && !occupied; count++) {
        occupied = (await post({})).status === 429;
        if (!occupied) await delay(25);
      }
      assert.ok(occupied, 'Partial body holds the local slot');
    } finally {
      partial.req.destroy();
    }
    await partialClosed;
    let recovered = false;
    for (let count = 0; count < 40 && !recovered; count++) {
      const result = await post({});
      assert.ok(result.status === 422 || result.status === 429);
      recovered = result.status === 422;
      if (!recovered) await delay(25);
    }
    assert.ok(recovered, 'Aborting the partial body releases the local slot');

    await admin.query('BEGIN; SELECT id FROM crm.installation_state WHERE id = 1 FOR UPDATE');
    try {
      await verify(post(input), 503, 'setup_lock_timeout');
      const interrupted = send(`${prefix}/complete`, { method: 'POST', host: direct, requestHeaders: headers, body: JSON.stringify(input) });
      const closed = assert.rejects(interrupted.result);
      let waiting = false;
      for (let count = 0; count < 40 && !waiting; count++) {
        await admin.query('SELECT pg_stat_clear_snapshot()');
        const { rows } = await admin.query(`SELECT EXISTS (
          SELECT FROM pg_stat_activity WHERE usename = 'crm_app' AND datname = current_database()
          AND wait_event_type = 'Lock' AND query LIKE '%FROM crm.installation_state%FOR UPDATE'
        ) AS waiting`);
        waiting = rows[0].waiting;
        if (!waiting) await delay(20);
      }
      assert.ok(waiting, 'POST reached the transaction');
      interrupted.req.destroy();
      await closed;
      await verify(post(input), 429, 'setup_busy');
      await delay(1200);
    } finally {
      await admin.query('ROLLBACK');
    }
    await assertEmpty();

    await admin.query("ALTER TABLE crm.company ADD CONSTRAINT fixture_rollback CHECK (name <> 'Rollback')");
    try {
      const failure = await verify(post({ ...input, companyName: 'Rollback' }), 500, 'setup_failed');
      assert.deepEqual(failure.payload, { error: { code: 'setup_failed' } });
      await assertEmpty();
    } finally {
      await admin.query('ALTER TABLE crm.company DROP CONSTRAINT fixture_rollback');
    }

    const finalHeaders = { ...headers, 'sec-fetch-site': 'same-origin', 'transfer-encoding': 'chunked' };
    const done = await verify(normalizedPost
      ? normalizedPost(JSON.stringify(input), finalHeaders).result
      : post(input, { requestHeaders: finalHeaders }), 200);
    assert.deepEqual(done.payload, { completed: true });
    assert.deepEqual((await verify(send(`${prefix}/status`).result, 200)).payload, { completed: true });
    await verify(send(`${prefix}/options`).result, 409, 'setup_completed');
    await verify(post(input), 409, 'setup_completed');
    if (normalizedPost) await verify(normalizedPost(JSON.stringify(input)).result, 409, 'setup_completed');
    const { rows } = await admin.query(`SELECT u.password_hash, u.status, c.name, s.language_tag, s.base_currency, s.time_zone
      FROM crm.installation_state i JOIN crm.users u ON u.id = i.first_admin_user_id
      JOIN crm.company c ON c.id = i.company_id JOIN crm.settings s ON s.company_id = c.id
      WHERE i.id = 1 AND i.completed_at IS NOT NULL`);
    assert.equal(rows.length, 1);
    const { password_hash: hash, ...settings } = rows[0];
    assert.deepEqual(settings, {
      status: 'active', name: 'Example', language_tag: 'ru', base_currency: 'EUR', time_zone: 'UTC',
    });
    const parts = /^\$argon2id\$v=19\$m=65536,t=3,p=1\$([A-Za-z0-9+/]{22})\$([A-Za-z0-9+/]{43})$/.exec(hash);
    assert.ok(parts, 'Stored hash has the approved PHC format');
    const actual = await derive('argon2id', {
      message: Buffer.from(input.password.normalize('NFC')), nonce: Buffer.from(parts[1], 'base64'),
      memory: 65536, passes: 3, parallelism: 1, tagLength: 32,
    });
    assert.ok(actual.equals(Buffer.from(parts[2], 'base64')), 'Stored hash matches normalized password');
  } catch (error) {
    failures.push(error);
  }

  try {
    await admin.end();
  } catch (error) {
    failures.push(error);
  }

  if (failures.length > 1) throw new AggregateError(failures, 'Initial setup test and PostgreSQL cleanup failed');
  if (failures.length === 1) throw failures[0];
});

test('PostgreSQL outage never appears as an uninitialized installation', {
  skip: !enabled || !databaseOffline, timeout: 15000,
}, async () => {
  for (const resource of ['status', 'options']) {
    await verify(send(`${prefix}/${resource}`).result, 503, 'database_unavailable');
  }
  await verify(send(`${prefix}/complete`, {
    method: 'POST', requestHeaders: headers, body: '{}',
  }).result, 503, 'database_unavailable');
});
