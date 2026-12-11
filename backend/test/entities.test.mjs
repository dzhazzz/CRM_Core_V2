import assert from 'node:assert/strict';
import { EventEmitter, once } from 'node:events';
import test from 'node:test';
import { activeSession, authorizationContext } from '../../dist/backend/auth/auth.guard.js';
import { DatabaseFailure } from '../../dist/backend/database/database.service.js';
import { EntityFailure } from '../../dist/backend/entities/entities-errors.js';
import { entitiesRawRoute } from '../../dist/backend/entities/entities-http.js';
import { requireEntityRequest } from '../../dist/backend/entities/entities-permission.js';
import { EntitiesService } from '../../dist/backend/entities/entities.service.js';
import { assertEntityUnicodeRuntime, isEntityCode, parseEntityListQuery, validateEntityCreate, validateEntityPatch } from '../../dist/backend/entities/entities-validation.js';
import { PermissionEngine } from '../../dist/backend/permissions/permission-engine.js';
import { startRawOperation } from '../../dist/backend/security/raw-http.js';

function rejectsCode(fn, code, fields) {
  assert.throws(fn, error => {
    assert.equal(error.code, code);
    if (fields) assert.deepEqual(error.getResponse().error.fields, fields);
    return true;
  });
}
const createName = name => validateEntityCreate({ name, code: 'example' }).name;

test('names use Unicode 17 NFC, space normalization and full case folding', () => {
  assertEntityUnicodeRuntime();
  assert.deepEqual(createName('  Продажи\u00a0  Север  '), { name: 'Продажи Север', nameKey: 'продажи север' });
  for (const [a, b] of [['Équipe', 'E\u0301quipe'], ['Straße', 'STRASSE'], ['Σ', 'ς'], ['\u1c89', '\u1c8a'], ['ﬃ', 'FFI']]) {
    assert.equal(createName(a).nameKey, createName(b).nameKey);
  }
  for (const [a, b] of [['Е', 'Ё'], ['I', 'İ'], ['cafe', 'café']]) {
    assert.notEqual(createName(a).nameKey, createName(b).nameKey);
  }
  assert.equal(createName('देवनागरी #1*').name, 'देवनागरी #1*');
  assert.equal(createName('\u{10400}').nameKey, '\u{10428}');
});

test('names reject invalid scalars, controls and emoji before normalization', () => {
  for (const name of ['Тест\t', 'Тест\n', 'Тест\u200b', '1️⃣', '‼', 'a\u034f', 'a\uD800', '\u0301a', '1\u0301']) {
    rejectsCode(() => createName(name), 'validation_failed', [{ field: 'name', code: 'invalid_characters' }]);
  }
  assert.equal(createName('e\u0301'.repeat(128)).name.length, 128);
  rejectsCode(() => createName('a'.repeat(129)), 'validation_failed', [{ field: 'name', code: 'too_long' }]);
  rejectsCode(() => createName('\u3000 '), 'validation_failed', [{ field: 'name', code: 'required' }]);
});

test('system code has full ASCII snake_case matching and 1–64 character bounds', () => {
  for (const code of ['a','records_2','a'.repeat(64)]) assert.equal(isEntityCode(code), true);
  for (const code of ['','A','a__b','a_','a\n','a\r','a\u2028','0a',' a','a'.repeat(65),null]) {
    assert.equal(isEntityCode(code), false);
  }
  rejectsCode(() => validateEntityCreate({ name: 'Valid', code: 'A' }), 'validation_failed', [
    { field: 'code', code: 'invalid_format' },
  ]);
});

test('descriptions retain text and use scalar length after newline normalization', () => {
  for (const value of [null, '', '\r\n\t\u00a0']) assert.deepEqual(validateEntityPatch({ description: value }), { description: null });
  assert.deepEqual(validateEntityPatch({ description: ' a\r\nb\rc\t😀 ' }), { description: ' a\nb\nc\t😀 ' });
  assert.equal(validateEntityPatch({ description: '😀'.repeat(2000) }).description, '😀'.repeat(2000));
  for (const value of ['\u0000','\uDFFF']) {
    rejectsCode(() => validateEntityPatch({ description: value }), 'validation_failed', [
      { field: 'description', code: 'invalid_characters' },
    ]);
  }
  rejectsCode(() => validateEntityPatch({ description: '😀'.repeat(2001) }), 'validation_failed', [
    { field: 'description', code: 'too_long' },
  ]);
});

test('body allowlists and immutable attributes are applied independently', () => {
  rejectsCode(() => validateEntityCreate({}), 'validation_failed', [
    { field: 'name', code: 'required' }, { field: 'code', code: 'required' },
  ]);
  assert.deepEqual(validateEntityPatch({ name: ' A ' }), { name: { name: 'A', nameKey: 'a' } });
  assert.equal(validateEntityCreate({ name: 'A', code: 'a' }).description, null);
  rejectsCode(() => validateEntityPatch({ code: 'a' }), 'validation_failed', [{ field: 'code', code: 'immutable' }]);
  for (const body of [{}, { id: 'x' }, { name_key: 'x' }, { systemFields: [] }, JSON.parse('{"__proto__":{}}')]) {
    rejectsCode(() => validateEntityPatch(body), 'invalid_request');
  }
  rejectsCode(() => validateEntityCreate({ name: 'A', code: 'a', id: 'x' }), 'invalid_request');
});

test('list query has strict keys, values and length', () => {
  assert.deepEqual(parseEntityListQuery(''), { page: 1, pageSize: 25, code: null });
  assert.deepEqual(parseEntityListQuery('code=e_2026&pageSize=100&page=2147483647'), {
    page: 2147483647, pageSize: 100, code: 'e_2026',
  });
  for (const query of ['page=01','page=0','page=+1','page=-1','page=2147483648','page=1&page=2',
    'pageSize=11','code=A','code=','code=%61','%63ode=a','page=1\n','page=1&','other=x','page='+'9'.repeat(256)]) {
    rejectsCode(() => parseEntityListQuery(query), 'invalid_request');
  }
});

const actor = { userId: '4b9d3828-c510-4c54-aa23-745f4ee3da18', digest: Buffer.alloc(32) };
const authenticated = (role, contextId = actor.userId) => ({
  [activeSession]: { user: { id: actor.userId } }, [authorizationContext]: { userId: contextId, role },
});

test('administrative guard allows only verified matching client_admin', () => {
  const permissions = new PermissionEngine();
  assert.equal(requireEntityRequest(permissions, authenticated('client_admin')), actor.userId);
  rejectsCode(() => requireEntityRequest(permissions, authenticated('user')), 'permission_denied');
  for (const request of [{}, authenticated('unexpected'), authenticated('client_admin','another-session')]) {
    rejectsCode(() => requireEntityRequest(permissions, request), 'permission_unavailable');
  }
});

function rawRequest(url, method, headersDistinct = {}) {
  const request = Object.assign(new EventEmitter(), { url, method, headersDistinct, httpVersionMajor: 1, httpVersionMinor: 1 });
  const headers = {};
  const response = Object.assign(new EventEmitter(), {
    headers, setHeader: (name, value) => { headers[name.toLowerCase()] = value; },
    removeHeader: name => delete headers[name.toLowerCase()],
    writeHead(status) { this.statusCode = status; this.headersSent = true; },
    end(body) { this.body = body; this.emit('finish'); },
  });
  return { request, response };
}

test('raw routes reject aliases, disallowed methods and bodies before parsing', () => {
  const id = '94d817c1-3f21-4127-a095-ebea8bab544e';
  const base = '/api/v1/entities';
  for (const [url,method,headers,status,allow] of [
    [base, 'PUT', {}, 405, 'GET, POST'],
    [base+'/'+id, 'HEAD', {}, 405, 'GET, PATCH, DELETE'],
    [base+'/', 'GET', {}, 400],
    ['/api/v1/%65ntities', 'GET', {}, 400],
    [base+'/'+id+'?', 'GET', {}, 400],
    [base+'/'+id.toUpperCase(), 'GET', {}, 400],
    [base, 'GET', { 'content-length': ['1'] }, 400],
    [base+'/'+id, 'DELETE', { 'transfer-encoding': ['chunked'] }, 400],
  ]) {
    const { request, response } = rawRequest(url, method, headers);
    assert.equal(entitiesRawRoute.match(request), true);
    assert.equal(entitiesRawRoute.accept(request, response), false);
    assert.equal(response.statusCode, status);
    assert.equal(response.headers['cache-control'], 'no-store');
    assert.equal(response.headers.allow, allow);
  }
});

test('deadline distinguishes pre-COMMIT and unknown outcome after COMMIT', async () => {
  for (const commitSent of [false, true]) {
    const { request, response } = rawRequest('/api/v1/entities','POST');
    const keepAlive = setTimeout(() => {}, 1_000);
    try {
      const completed = once(response, 'finish');
      const operation = startRawOperation(request, response, 20, true, sent =>
        new EntityFailure(sent ? 'entity_outcome_unknown' : 'entities_unavailable'));
      if (commitSent) operation.beforeCommit();
      await completed;
      assert.equal(response.statusCode, 503);
      assert.equal(JSON.parse(response.body).error.code, commitSent ? 'entity_outcome_unknown' : 'entities_unavailable');
      assert.equal(operation.signal.aborted, true);
      assert.equal(request.listenerCount('end'), 0);
    } finally { clearTimeout(keepAlive); }
  }
});

test('a lost COMMIT confirmation is mapped to an unknown outcome without retry', async () => {
  let calls = 0;
  const service = new EntitiesService({
    transaction: async (_run, settings) => {
      calls++;
      assert.equal(settings.interruptOnAbort, true);
      settings.beforeCommit();
      throw new DatabaseFailure('commit_unknown');
    },
  }, new PermissionEngine());
  const operation = {
    check() {}, beforeCommit() {}, confirmCommit: () => assert.fail('Unexpected confirmation'),
    signal: new AbortController().signal,
  };
  await assert.rejects(service.delete(actor, '94d817c1-3f21-4127-a095-ebea8bab544e', operation),
    { code: 'entity_outcome_unknown' });
  assert.equal(calls, 1);
});
