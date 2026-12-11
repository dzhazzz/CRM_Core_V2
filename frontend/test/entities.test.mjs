import assert from 'node:assert/strict';
import { after, test } from 'node:test';
import { createServer } from 'vite';

const vite = await createServer({ configFile: false, server: { middlewareMode: true, ws: false }, appType: 'custom' });
after(() => vite.close());
const load = name => vite.ssrLoadModule('/frontend/src/features/entities/' + name + '.ts');
const { changedEntityFields, isEntityCode, normalizeEntityName, normalizeEntityDescription, suggestEntityCode,
  validateEntityDraft } = await load('entities-model');
const { normalizeNfc17 } = await load('unicode-17-nfc');
const { createEntity, deleteEntity, getEntitiesPage, getEntity, updateEntity } = await load('entities-api');
const signal = new AbortController().signal;
const collection = '/api/v1/entities';
const id = 'a0000000-0000-4000-8000-000000000001';
const summary = { id, name: 'Продажи', code: 'sales' };
const fields = [['id', 'integer'], ['created_at', 'timestamptz'], ['updated_at', 'timestamptz'],
  ['created_by', 'user_uuid'], ['updated_by', 'user_uuid'], ['assignees', 'user_uuid_list']]
  .map(([key, type], index) => ({ id: id.slice(0, -1) + (index + 2), key, type, name: key }));
const detail = { ...summary, description: null, systemFields: fields };
const draft = { name: ' A ', code: 'a', description: '' };

test('name validation and descriptions use Unicode scalar counts and preserve the contract', () => {
  assert.equal(normalizeEntityName(' E\u0301quipe  Σ  '), 'Équipe Σ');
  assert.equal(normalizeEntityDescription('  \r\n\t'), null);
  assert.equal(normalizeEntityDescription(' a\r\nb\rc '), ' a\nb\nc ');
  for (const name of ['\u200Btext', '1️⃣', 'A\u0009', 'a🙃', '\u0301A', '1\u0301', '\uD800', 'A-\u0301']) {
    assert.equal(validateEntityDraft({ ...draft, name }, true).name, 'invalid_characters');
  }
  for (const name of ['A\u0301\u0302', '#*1', String.fromCodePoint(0x16ea0), '𐐀'.repeat(128)]) {
    assert.deepEqual(validateEntityDraft({ ...draft, name }, true), {});
  }
  assert.equal(validateEntityDraft({ ...draft, name: ' ' }, true).name, 'required');
  assert.equal(validateEntityDraft({ ...draft, name: '𐐀'.repeat(129) }, true).name, 'too_long');
  assert.equal(validateEntityDraft({ ...draft, description: '😀'.repeat(2000) }, true).description, undefined);
  assert.equal(validateEntityDraft({ ...draft, description: '😀'.repeat(2001) }, true).description, 'too_long');
  assert.equal(validateEntityDraft({ ...draft, description: 'a\u0085' }, true).description, 'invalid_characters');
  assert.equal(validateEntityDraft({ ...draft, description: 'a\uD800' }, true).description, 'invalid_characters');
});

test('code suggestion and strict code syntax follow the fixed transliteration and limits', () => {
  for (const [name, expected] of [['Ёлки — 24', 'yolki_24'], ['2026 Отчёты', 'e_2026_otchyoty'],
    ['ЩъЬЙ', 'shchy'], ['客户', ''], ['  ABC---12  ', 'abc_12'], ['A'.repeat(63) + '-b', 'a'.repeat(63)]]) {
    assert.equal(suggestEntityCode(name), expected);
  }
  for (const code of ['a', 'a_01', 'a'.repeat(64)]) assert.equal(isEntityCode(code), true);
  for (const code of ['A', 'a__b', 'a_', 'a\n', ' a', '1a', 'a'.repeat(65)]) assert.equal(isEntityCode(code), false);
});

test('partial PATCH keeps normalized no-op fields out of the request and clears an explicit description', () => {
  const baseline = { name: 'Équipe', code: 'eq', description: ' a\nb ' };
  assert.deepEqual(changedEntityFields({ name: ' E\u0301quipe ', code: 'eq', description: ' a\r\nb ' }, baseline), {});
  assert.deepEqual(changedEntityFields({ name: 'Équipe', code: 'eq', description: ' \t ' }, baseline), { description: null });
  assert.deepEqual(changedEntityFields({ name: 'Новое', code: 'different', description: ' a\nb ' }, baseline),
    { name: 'Новое' });
});

test('Unicode 17 normalization is independent of native NFC and keeps case changes in PATCH', t => {
  t.mock.method(String.prototype, 'normalize', () => { throw new Error('Native NFC used'); });
  const baseline = { name: 'A\u0327\u1acf', code: 'a', description: null };
  const equivalent = { name: ' A\u1acf\u0327 ', code: 'a', description: '' };
  assert.equal(normalizeEntityName(equivalent.name), baseline.name);
  assert.deepEqual(validateEntityDraft(equivalent, false), {});
  assert.deepEqual(changedEntityFields(equivalent, baseline), {});
  assert.deepEqual(changedEntityFields({ ...equivalent, description: 'note' }, baseline), { description: 'note' });
  assert.deepEqual(changedEntityFields({ ...equivalent, name: 'a\u1acf\u0327' }, baseline),
    { name: 'a\u1acf\u0327' });
  assert.equal(suggestEntityCode('Е\u0308лки'), 'yolki');
  assert.deepEqual(validateEntityDraft({ ...draft, name: 'E\u0301'.repeat(128) }, true), {});
  assert.equal(validateEntityDraft({ ...draft, name: 'E\u0301'.repeat(129) }, true).name, 'too_long');
});

test('NFC handles canonical blocking, composition exclusions, singleton mappings and Hangul', () => {
  for (const [source, expected] of [
    ['A\u0305\u0301', 'A\u0305\u0301'],
    ['A\u0301\u0305', 'Á\u0305'],
    ['\u0315\u0300', '\u0300\u0315'],
    ['\u0344', '\u0308\u0301'],
    ['\u212b', 'Å'],
    ['\ufb03', '\ufb03'],
    ['\u1100\u1161\u11a8', '각'],
    ['가\u11a8', '각'],
    ['\u{2f800}', '丽'],
  ]) {
    assert.equal(normalizeNfc17(source), expected);
    assert.equal(normalizeNfc17(expected), expected);
  }
});

test('API verifies page, card, Location and statuses and supplies CSRF only for writes', async t => {
  const seen = [];
  const json = (value, status = 200, headers = {}) => new Response(JSON.stringify(value), {
    status, headers: { 'Content-Type': 'application/json', ...headers },
  });
  const reply = [
    json({ items: [summary], page: 1, total: 1, pageSize: 10 }),
    json(detail, 201, { Location: collection + '/' + id }),
    json(detail),
    json(detail),
    new Response(null, { status: 204 }),
    json({ ...detail, systemFields: [] }),
    json({ error: { code: 'permission_denied' } }, 503),
    json(detail, 201),
    json({ error: { code: 'validation_failed', fields: [{ field: 'name', code: 'required' }] } }, 422),
  ];
  t.mock.method(globalThis, 'fetch', async (path, init) => {
    seen.push([path, init]);
    return reply.shift();
  });
  assert.equal((await getEntitiesPage(3, 10, signal, 'sales')).ok, true);
  assert.equal(seen[0][0], collection + '?page=3&pageSize=10&code=sales');
  assert.deepEqual(await createEntity({ name: 'Продажи', code: 'sales', description: null }, 'fixture', signal),
    { ok: true, value: detail });
  assert.deepEqual(await getEntity(id, signal), { ok: true, value: detail });
  assert.equal((await updateEntity(id, { description: null }, 'fixture', signal)).ok, true);
  assert.deepEqual(JSON.parse(seen[3][1].body), { description: null });
  assert.equal((await deleteEntity(id, 'fixture', signal)).ok, true);
  assert.equal(seen[4][1].body, undefined);
  assert.deepEqual(await getEntity(id, signal), { ok: false, code: 'unverified_response' });
  assert.deepEqual(await getEntity(id, signal), { ok: false, code: 'unverified_response' });
  assert.deepEqual(await createEntity({ name: 'Продажи', code: 'sales', description: null }, 'fixture', signal),
    { ok: false, code: 'entity_outcome_unknown' });
  assert.deepEqual(await updateEntity(id, { name: '' }, 'fixture', signal),
    { ok: false, code: 'validation_failed', fields: { name: 'required' } });
  for (const [, init] of seen) {
    assert.equal(init.redirect, 'error');
    assert.equal(init.credentials, 'same-origin');
    assert.equal(init.cache, 'no-store');
    assert.equal(init.headers?.['X-CRM-CSRF'], init.method === 'GET' ? undefined : 'fixture');
  }
});

test('a lost mutation response produces a single unknown result without retry', async t => {
  const fetch = t.mock.method(globalThis, 'fetch', async () => { throw new Error('test disconnect'); });
  assert.deepEqual(await deleteEntity(id, 'fixture', signal), { ok: false, code: 'entity_outcome_unknown' });
  assert.equal(fetch.mock.callCount(), 1);
});
