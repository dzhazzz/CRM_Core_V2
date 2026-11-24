import assert from 'node:assert/strict';
import { after, test } from 'node:test';
import { createServer } from 'vite';

const vite = await createServer({ configFile: false, server: { middlewareMode: true, ws: false }, appType: 'custom' });
after(() => vite.close());
const load = (name) => vite.ssrLoadModule(`/frontend/src/features/initial-setup/${name}.ts`);
const { validate, toInput, groupZones } = await load('setup-validation');
const { complete, getOptions, getStatus } = await load('setup-api');
const { initialState, reducer } = await load('setup-state');

const options = { languages: ['ru'], currencies: ['RUB'], timeZones: ['UTC', 'Europe/Moscow'] };
const values = {
  login: 'first.admin', displayName: '  Ирина  ', password: ' пароль для теста e\u0301 ',
  confirmPassword: ' пароль для теста é ', companyName: '  Пример  ', language: 'ru', baseCurrency: 'RUB', timeZone: 'UTC',
};

test('validation applies NFC and lengths without trimming the password or changing the login', () => {
  assert.deepEqual(validate(values, options), {});
  assert.deepEqual(toInput(values), {
    login: 'first.admin', displayName: 'Ирина', password: ' пароль для теста é ',
    companyName: 'Пример', language: 'ru', baseCurrency: 'RUB', timeZone: 'UTC',
  });
  assert.equal(validate({ ...values, login: ' First.admin ' }, options).login, 'invalid_format');
  assert.equal(validate({ ...values, password: '😀'.repeat(128) }, options).password, undefined);
  assert.equal(validate({ ...values, password: '😀'.repeat(129) }, options).password, 'invalid_length');
  assert.equal(validate({ ...values, password: '😀'.repeat(14) }, options).password, 'invalid_length');
  assert.equal(validate({ ...values, displayName: 'é'.repeat(129) }, options).displayName, 'invalid_length');
  assert.equal(validate({ ...values, companyName: '🎈'.repeat(200) }, options).companyName, undefined);
  assert.equal(validate({ ...values, companyName: '🎈'.repeat(201) }, options).companyName, 'invalid_length');
  assert.equal(validate({ ...values, displayName: 'a\u0085' }, options).displayName, 'invalid_character');
  assert.equal(validate({ ...values, companyName: '\ud800' }, options).companyName, 'invalid_character');
  assert.equal(validate({ ...values, confirmPassword: ' пароль для теста é' }, options).confirmPassword, 'mismatch');
  assert.equal(validate({ ...values, timeZone: 'Etc/UTC' }, options).timeZone, 'unsupported_value');
  assert.deepEqual([...groupZones(options.timeZones)], [['Другие', ['UTC']], ['Europe', ['Europe/Moscow']]]);
});

function json(value, status = 200) {
  return new Response(JSON.stringify(value), { status, headers: { 'Content-Type': 'application/json; charset=utf-8' } });
}

test('API uses the canonical same-origin transport and sends exactly seven fields', async (t) => {
  const fetch = t.mock.method(globalThis, 'fetch', async (_url, init) => init.method === 'POST' ? json({ completed: true }) : json({ completed: false }));
  assert.deepEqual(await getStatus(), { ok: true, value: { completed: false } });
  assert.equal((await complete({ ...toInput(values), confirmPassword: 'omitted', extra: 'omitted' })).ok, true);
  const [url, init] = fetch.mock.calls[1].arguments;
  assert.equal(url, '/api/v1/initial-setup/complete');
  assert.deepEqual(JSON.parse(init.body), toInput(values));
  assert.deepEqual(init.headers, { 'Content-Type': 'application/json', 'X-CRM-Setup': '1' });
  assert.equal(init.cache, 'no-store');
  assert.equal(init.mode, 'same-origin');
  assert.equal(init.redirect, 'error');
  assert.equal(init.credentials, 'same-origin');
});

test('API rejects invalid responses and all mismatches between status and error code', async (t) => {
  const fetch = t.mock.method(globalThis, 'fetch');
  const answers = [
    [400, 'invalid_request'], [400, 'invalid_json'], [400, 'duplicate_field'], [403, 'setup_request_rejected'],
    [408, 'request_timeout'], [409, 'setup_completed'], [413, 'payload_too_large'], [415, 'unsupported_media_type'],
    [422, 'validation_failed'], [429, 'setup_busy'], [500, 'setup_failed'], [500, 'setup_state_invalid'],
    [503, 'database_unavailable'], [503, 'setup_lock_timeout'], [503, 'setup_outcome_unknown'],
  ];
  for (const [status, code] of answers) {
    fetch.mock.mockImplementation(async () => json({ error: { code } }, status));
    assert.deepEqual(await complete(toInput(values)), { ok: false, code });
  }
  for (const response of [new Response(''), new Response('<html>proxy</html>'), json({ completed: false }),
    json({ completed: true, unexpected: true }), json({ error: { code: 'setup_completed' } }, 503)]) {
    fetch.mock.mockImplementation(async () => response);
    assert.deepEqual(await complete(toInput(values)), { ok: false, code: 'unverified_response' });
  }
  fetch.mock.mockImplementation(async () => json({ error: { code: 'validation_failed', fields: [
    { field: 'login', code: 'invalid_format' }, { field: 'other', code: 'required' }, { field: 'password', code: 'arbitrary' },
  ] } }, 422));
  assert.deepEqual(await complete(toInput(values)), { ok: false, code: 'validation_failed', fields: { login: 'invalid_format' } });
  fetch.mock.mockImplementation(async () => json({ ...options, currencies: [1] }));
  assert.equal((await getOptions()).ok, false);
  fetch.mock.mockImplementation(async () => json(options));
  assert.deepEqual(await getOptions(), { ok: true, value: options });
});

test('API deadline covers reading the response body and reconciliation uses a GET deadline', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  t.mock.method(globalThis, 'fetch', async () => new Response(new ReadableStream(), {
    headers: { 'Content-Type': 'application/json' },
  }));
  for (const [operation, deadline] of [[() => getStatus(), 15_000], [() => getOptions(), 15_000],
    [() => complete(toInput(values)), 30_000], [() => getStatus(undefined, true), 15_000]]) {
    let finished = false;
    const result = operation().then((value) => { finished = true; return value; });
    await Promise.resolve();
    t.mock.timers.tick(deadline - 1);
    await Promise.resolve();
    assert.equal(finished, false);
    t.mock.timers.tick(1);
    assert.deepEqual(await result, { ok: false, code: 'unverified_response' });
  }
});

test('reducer clears secrets, routes field errors and requires explicit resume after a status check', () => {
  const initial = initialState();
  const ready = reducer(initial, { type: 'ready', options, deviceZone: 'UTC' });
  assert.equal(ready.values.language, 'ru');
  assert.equal(ready.values.timeZone, 'UTC');
  assert.equal(ready.values.baseCurrency, '');
  assert.equal(reducer(initial, { type: 'ready', options, deviceZone: 'Etc/UTC' }).values.timeZone, '');
  const state = { ...ready, phase: 'posting', step: 'company', values };
  const error = reducer(state, { type: 'error', errors: { login: 'invalid_format' } });
  assert.equal(error.step, 'admin');
  assert.equal(error.focus.target, 'login');
  const uncertain = reducer(state, { type: 'uncertain' });
  assert.equal(uncertain.values.password, '');
  assert.equal(uncertain.values.confirmPassword, '');
  assert.equal(uncertain.values.companyName, values.companyName);
  const blocked = reducer(uncertain, { type: 'reconciled', canResume: false });
  assert.equal(reducer(blocked, { type: 'resume' }), blocked);
  const resume = reducer(uncertain, { type: 'reconciled', canResume: true });
  assert.equal(reducer(resume, { type: 'resume' }).focus.target, 'password');
  assert.equal(reducer(state, { type: 'finish', phase: 'success' }).values.password, '');
  assert.deepEqual(reducer(state, { type: 'reset' }).values, initial.values);
});
