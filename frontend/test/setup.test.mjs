import assert from 'node:assert/strict';
import { after, test } from 'node:test';
import { createServer } from 'vite';

const vite = await createServer({ configFile: false, server: { middlewareMode: true, ws: false }, appType: 'custom' });
after(() => vite.close());
const load = (name) => vite.ssrLoadModule(`/frontend/src/features/initial-setup/${name}.ts`);
const { emptyValues, validate, toInput, groupZones, phoneNumber } = await load('setup-validation');
const { complete, getOptions, getStatus } = await load('setup-api');
const { initialState, reducer } = await load('setup-state');
const { centerCrop, quantizeCrop, prepareAvatar } = await load('avatar-image');
const { getSession, login } = await vite.ssrLoadModule('/frontend/src/features/auth/auth-api.ts');

const options = { languages: ['ru'], currencies: ['RUB'], timeZones: ['UTC', 'Europe/Moscow'] };
const values = {
  ...emptyValues(), login: 'first.admin', lastName: '  Ильина  ', firstName: '  Ирина  ',
  email: '  ТЕСТ@ПРИМЕР.РФ  ', password: ' пароль для теста e\u0301 ',
  companyName: '  Пример  ', language: 'ru', baseCurrency: 'RUB', timeZone: 'UTC',
};

test('validation applies NFC and lengths without trimming the password or changing the login', () => {
  assert.deepEqual(validate(values, options), {});
  assert.deepEqual(toInput(values), {
    login: 'first.admin', lastName: 'Ильина', firstName: 'Ирина', email: 'ТЕСТ@ПРИМЕР.РФ', password: ' пароль для теста é ',
    companyName: 'Пример', language: 'ru', baseCurrency: 'RUB', timeZone: 'UTC',
  });
  assert.equal(validate({ ...values, login: ' First.admin ' }, options).login, 'invalid_format');
  assert.equal(validate({ ...values, password: '😀'.repeat(128) }, options).password, undefined);
  assert.equal(validate({ ...values, password: '😀'.repeat(129) }, options).password, 'invalid_length');
  assert.equal(validate({ ...values, password: '😀'.repeat(14) }, options).password, 'invalid_length');
  assert.equal(validate({ ...values, firstName: 'é'.repeat(101) }, options).firstName, 'invalid_length');
  assert.equal(validate({ ...values, companyName: '🎈'.repeat(200) }, options).companyName, undefined);
  assert.equal(validate({ ...values, companyName: '🎈'.repeat(201) }, options).companyName, 'invalid_length');
  assert.equal(validate({ ...values, firstName: 'a\u0085' }, options).firstName, 'invalid_character');
  assert.equal(validate({ ...values, companyName: '\ud800' }, options).companyName, 'invalid_character');
  assert.equal(validate({ ...values, email: 'a@@b' }, options).email, 'invalid_format');
  assert.equal(validate({ ...values, max: 'я'.repeat(2048) }, options).max, undefined);
  assert.equal(validate({ ...values, max: 'я'.repeat(2049) }, options).max, 'invalid_length');
  assert.equal(validate({ ...values, timeZone: 'Etc/UTC' }, options).timeZone, 'unsupported_value');
  assert.deepEqual([...groupZones(options.timeZones)], [['Другие', ['UTC']], ['Europe', ['Europe/Moscow']]]);
});

function json(value, status = 200, headers = {}) {
  return new Response(JSON.stringify(value), { status, headers: { 'Content-Type': 'application/json; charset=utf-8', ...headers } });
}

test('API sends one same-origin multipart with nine required fields when optional fields are empty', async (t) => {
  const fetch = t.mock.method(globalThis, 'fetch', async (_url, init) => init.method === 'POST' ? json({ completed: true }) : json({ completed: false }));
  assert.deepEqual(await getStatus(), { ok: true, value: { completed: false } });
  assert.equal((await complete({ ...toInput(values), phoneRegion: 'RU', extra: 'omitted' })).ok, true);
  const [url, init] = fetch.mock.calls[1].arguments;
  assert.equal(url, '/api/v1/initial-setup/complete');
  assert.deepEqual(Object.fromEntries(init.body), toInput(values));
  assert.equal([...init.body.keys()].length, 9);
  assert.deepEqual(init.headers, { 'X-CRM-Setup': '1' });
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
    [422, 'validation_failed'], [500, 'setup_failed'], [500, 'setup_state_invalid'],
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
    { field: 'login', code: 'invalid_format' }, { field: 'other', code: 'required' },
    { field: 'password', code: 'arbitrary' }, { field: 'avatarImageHeight', code: 'invalid_format' },
  ] } }, 422));
  assert.deepEqual(await complete(toInput(values)), { ok: false, code: 'validation_failed',
    fields: { login: 'invalid_format', avatar: 'invalid_format' } });
  fetch.mock.mockImplementation(async () => json({ error: { code: 'setup_busy' } }, 429, { 'Retry-After': '2' }));
  const before = Date.now();
  const busy = await complete(toInput(values));
  assert.equal(busy.code, 'setup_busy');
  assert.ok(busy.retryAt >= before + 2000 && busy.retryAt <= Date.now() + 2000);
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
    [() => complete(toInput(values)), 105_000], [() => getStatus(undefined, true), 15_000]]) {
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
  assert.equal(uncertain.values.companyName, values.companyName);
  const blocked = reducer(uncertain, { type: 'reconciled', canResume: false });
  assert.equal(reducer(blocked, { type: 'resume' }), blocked);
  const resume = reducer(uncertain, { type: 'reconciled', canResume: true });
  assert.equal(reducer(resume, { type: 'resume' }).focus.target, 'password');
  assert.equal(reducer(state, { type: 'finish', phase: 'success' }).values.password, '');
  assert.deepEqual(reducer(state, { type: 'reset' }).values, initial.values);
});

test('optional phone uses the selected calling code and checks E.164 syntax only', () => {
  assert.equal(phoneNumber('', 'RU'), '');
  assert.equal(phoneNumber('  (999) 123-45-67 ', 'RU'), '+79991234567');
  assert.equal(phoneNumber('1', 'RU'), '+71');
  assert.equal(phoneNumber('+44 20 1234 5678', 'GB'), '+442012345678');
  assert.equal(phoneNumber('+44 20 1234 5678', 'RU'), null);
  assert.equal(phoneNumber('1'.repeat(14), 'RU'), '+7' + '1'.repeat(14));
  assert.equal(phoneNumber('1'.repeat(15), 'RU'), null);
  assert.equal(phoneNumber('1a2', 'RU'), null);
  assert.equal(phoneNumber('+1 (202) 555-0144', ''), '+12025550144');
  assert.equal(phoneNumber('+800 12345678', ''), '+80012345678');
  assert.equal(phoneNumber('2025550144', ''), null);
  assert.equal(phoneNumber('+0123', ''), null);
  assert.equal(toInput({ ...values, phone: '', phoneRegion: 'GB' }).phone, undefined);
  assert.equal(toInput({ ...values, phone: '20 1234 5678', phoneRegion: 'GB' }).phone, '+442012345678');
});

test('crop rounds halves up and clamps a square to the oriented raster', () => {
  const oriented = { width: 480, height: 640 };
  assert.deepEqual(centerCrop(oriented), { x: 0, y: 80, size: 480 });
  assert.deepEqual(quantizeCrop(oriented, 0.5, 4.5, 99.5), { x: 1, y: 5, size: 100 });
  assert.deepEqual(quantizeCrop(oriented, 800, -2, 640), { x: 0, y: 0, size: 480 });
  assert.deepEqual(quantizeCrop(oriented, 480, 640, 0.2), { x: 479, y: 639, size: 1 });
});

test('multipart includes twenty text parts and the original File with all optional fields present', async (t) => {
  const fetch = t.mock.method(globalThis, 'fetch', async () => json({ completed: true }));
  const file = new File([Uint8Array.of(1, 2, 0, 255)], 'original.png', { type: 'image/png' });
  const preview = new Blob([Uint8Array.of(12, 34)], { type: 'image/png' });
  const image = { file, preview, width: 300, height: 400 };
  const input = toInput({ ...values, middleName: ' Тестовна ', position: ' Менеджер ', phone: '9991234567',
    telegram: ' контакт ', whatsapp: ' номер ', max: ' профиль ' }, { image, crop: { x: 2, y: 4, size: 280 } });
  assert.equal((await complete(input)).ok, true);
  const [, { body }] = fetch.mock.calls[0].arguments;
  assert.equal([...body.keys()].length, 21);
  const { avatar, ...text } = input;
  assert.deepEqual(Object.fromEntries([...body].filter(([name]) => name !== 'avatar')), {
    ...text, avatarCropX: '2', avatarCropY: '4', avatarCropSize: '280', avatarImageWidth: '300', avatarImageHeight: '400',
  });
  assert.equal(body.get('avatar'), file);
  assert.deepEqual(new Uint8Array(await body.get('avatar').arrayBuffer()), Uint8Array.of(1, 2, 0, 255));
});

test('invalid and oversized files are rejected before preview', async () => {
  await assert.rejects(prepareAvatar(new File(['invalid'], 'picture.png')), { code: 'invalid_format' });
  await assert.rejects(prepareAvatar(new File([new Uint8Array(5_000_001)], 'picture.png')), { code: 'invalid_length' });
});

test('Auth reads schema 000003 on login and session, and rejects legacy or incomplete user objects', async (t) => {
  const user = { id: '10000000-0000-4000-8000-000000000001', login: values.login,
    lastName: 'Ильина', firstName: 'Ирина', middleName: null };
  const session = { user, expiresAt: new Date(Date.now() + 60_000).toISOString(), csrfToken: 'A'.repeat(43) };
  Object.defineProperty(globalThis, 'location', { configurable: true, value: new URL('https://crm.example.test/') });
  t.after(() => { delete globalThis.location; });
  const fetch = t.mock.method(globalThis, 'fetch', async path => Object.defineProperties(json(session), {
    type: { value: 'basic' }, url: { value: `https://crm.example.test${path}` },
  }));
  const signal = new AbortController().signal;
  assert.deepEqual(await getSession(signal), { ok: true, value: session });
  const finalHeaders = t.mock.fn();
  assert.deepEqual(await login({ login: values.login, password: values.password }, signal, finalHeaders),
    { ok: true, value: session });
  assert.equal(finalHeaders.mock.callCount(), 1);
  assert.deepEqual(JSON.parse(fetch.mock.calls[1].arguments[1].body),
    { login: values.login, password: values.password.normalize('NFC') });
  fetch.mock.mockImplementation(async () => json({ ...session, user: { ...user, middleName: 'Тестовна' } }));
  assert.equal((await getSession(signal)).value.user.middleName, 'Тестовна');
  for (const invalid of [{ id: user.id, login: user.login, displayName: 'Ирина' },
    { ...user, middleName: undefined }, { ...user, firstName: ' ' }, { ...user, lastName: 'x'.repeat(101) }]) {
    fetch.mock.mockImplementation(async () => json({ ...session, user: invalid }));
    assert.deepEqual(await getSession(signal), { ok: false, code: 'unverified_response' });
  }
  fetch.mock.mockImplementation(async () => Object.defineProperties(json(session), {
    type: { value: 'basic' }, url: { value: 'https://crm.example.test/unexpected' },
  }));
  assert.deepEqual(await login({ login: values.login, password: values.password }, signal, finalHeaders),
    { ok: false, code: 'unverified_response' });
  assert.equal(finalHeaders.mock.callCount(), 1);
});
