import assert from 'node:assert/strict';
import test from 'node:test';
import { PermissionEngine } from '../../dist/backend/permissions/permission-engine.js';
import { parseRecordChange, parseRecordQuery, resolveRecordValues } from '../../dist/backend/entities/records-validation.js';

const first = '4dae6311-9c31-43fc-9e29-468bfa712226';
const second = 'b8796316-c73b-4308-a905-5322e2fdb87f';
const field = (id, settings = {}) => ({ id, required:false, multiline:false, defaultValue:null, ...settings });
const catalog = (...fields) => (async function* () { yield* fields; })();

test('records:manage is an independent admin permission', () => {
  const permissions = new PermissionEngine();
  assert.equal(permissions.permits('records:manage','client_admin'),true);
  assert.equal(permissions.permits('records:manage','user'),false);
  assert.throws(()=>permissions.permits('records:manage',undefined));
});

test('record query rejects invalid encodings, aliases of keys and duplicate UUIDs', () => {
  assert.deepEqual(parseRecordQuery('page=2147483647&pageSize=50&fieldIds='+second+'%2C'+first),
    {page:2147483647,pageSize:50,fieldIds:[second,first]});
  for (const raw of ['page=1&%70age=2','page=0','page=2147483648','page=1%0a','pageSize=025','fieldIds=',
    'fieldIds='+first+','+first.toUpperCase(),'page=%FF','page=%','sort=id','&&page=1']) {
    assert.throws(()=>parseRecordQuery(raw),error=>error.code==='validation_failed'&&error.getStatus()===400);
  }
});

test('record values distinguish defaults, clear, and unchanged PATCH', async () => {
  const readFields = () => catalog(field(first,{defaultValue:'Default'}),field(second,{multiline:true,required:true}));
  const body = parseRecordChange({fieldValues:{[second]:'  First\r\nSecond  '}},false);
  const created = await resolveRecordValues(readFields(),body.values,undefined,true);
  assert.deepEqual(created,{values:{[first]:'Default',[second]:'First\nSecond'},changed:true});
  const noop = parseRecordChange({fieldValues:{[second]:'First\u2029Second'}},true);
  assert.deepEqual(await resolveRecordValues(readFields(),noop.values,created.values,false),{...created,changed:false});
  const clear = parseRecordChange({fieldValues:{[first]:null}},true);
  assert.deepEqual(await resolveRecordValues(readFields(),clear.values,created.values,false),
    {values:{[second]:'First\nSecond'},changed:true});
  await assert.rejects(resolveRecordValues(readFields(),new Map([[second,null]]),created.values,false),
    {code:'validation_failed'});
  await assert.rejects(resolveRecordValues(readFields(),new Map([[first,'bad\nvalue']]),created.values,false),
    {code:'validation_failed'});
  assert.throws(()=>parseRecordChange({assignees:[first,first.toUpperCase()]},false),{code:'validation_failed'});
  assert.throws(()=>parseRecordChange({fieldValues:{[first]:'one',[first.toUpperCase()]:'two'}},true),
    {code:'validation_failed'});
});
