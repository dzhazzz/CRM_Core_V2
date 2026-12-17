import 'reflect-metadata';
import assert from 'node:assert/strict';
import { randomBytes, randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { request as httpRequest } from 'node:http';
import { createConnection } from 'node:net';
import { setTimeout as delay } from 'node:timers/promises';
import test from 'node:test';
import { Module } from '@nestjs/common';
import { NestFactory } from '@nestjs/core';
import pg from 'pg';
import { AuthModule } from '../../dist/backend/auth/auth.module.js';
import { csrfToken, sessionDigest } from '../../dist/backend/auth/auth-http.js';
import { loadConfiguration } from '../../dist/backend/config/configuration.js';
import { DatabaseModule } from '../../dist/backend/database/database.module.js';
import { DatabaseService } from '../../dist/backend/database/database.service.js';
import { entitiesRawRoute, ENTITIES_PATH } from '../../dist/backend/entities/entities-http.js';
import { EntitiesModule } from '../../dist/backend/entities/entities.module.js';
import { registerHttpBodyParsers } from '../../dist/backend/initial-setup/initial-setup-http.js';

// Requires an empty disposable crm_entities_* database, migrated to schema 10.
// Connect as crm_app over loopback and provide the fixture administrator password file.
const enabled = process.env.CRM_TEST_ENTITIES === '1';

class FixtureModule {}
Module({ imports: [DatabaseModule, AuthModule, EntitiesModule] })(FixtureModule);

async function seed(admin) {
  const identities = new Map();
  await admin.query('BEGIN');
  try {
    for (const [login, role] of [['entity_admin', 'client_admin'], ['entity_member', 'user']]) {
      const id = randomUUID(), credential = randomBytes(32);
      await admin.query(
        'INSERT INTO crm.users (id,login,last_name,first_name,email,password_hash,role) VALUES ($1,$2,$3,$4,$5,$6,$7)',
        [id, login, 'Synthetic', 'Entity', login+'@example.invalid', 'synthetic hash', role],
      );
      await admin.query(
        "INSERT INTO crm.auth_sessions (user_id,auth_version,token_digest,expires_at) VALUES ($1,1,$2,clock_timestamp()+interval '1 hour')",
        [id, sessionDigest(credential)],
      );
      identities.set(role, { id, cookie: '__Host-crm_session='+credential.toString('base64url'), csrf: csrfToken(credential) });
      credential.fill(0);
    }
    const company = randomUUID();
    await admin.query("INSERT INTO crm.company (id,name) VALUES ($1,'Synthetic Entity Fixture')",[company]);
    await admin.query("INSERT INTO crm.settings VALUES ($1,'en','USD','UTC')",[company]);
    await admin.query('UPDATE crm.installation_state SET first_admin_user_id=$1, company_id=$2 WHERE id=1',
      [identities.get('client_admin').id,company]);
    await admin.query('COMMIT');
    return identities;
  } catch (error) {
    await admin.query('ROLLBACK');
    throw error;
  }
}

async function until(check, label, timeout = 3_000) {
  const deadline = performance.now() + timeout;
  do {
    if (await check()) return;
    await delay(15);
  } while (performance.now() < deadline);
  assert.fail('Timed out waiting for '+label);
}

test('ENTITY-01, FIELD-01 and DDE-01 on isolated PostgreSQL 17.12 schema 10', { skip: !enabled, timeout: 120_000 }, async t => {
  const { database, publicOrigin } = loadConfiguration();
  assert.equal(database.host, '127.0.0.1');
  assert.equal(database.user, 'crm_app');
  assert.match(database.database, /^crm_entities_[a-z0-9_]{1,39}$/);
  const adminPassword = (await readFile(process.env.CRM_TEST_ENTITIES_ADMIN_PASSWORD_FILE,'utf8')).trimEnd();
  const connectAdmin = async () => {
    const client = new pg.Client({
      host: database.host, port: database.port, database: database.database,
      user: 'postgres', password: adminPassword, connectionTimeoutMillis: 1500, statement_timeout: 6000,
    });
    await client.connect();
    return client;
  };
  const admin = await connectAdmin();
  t.after(() => admin.end());
  assert.deepEqual((await admin.query("SELECT current_setting('server_version_num') AS version")).rows,[{version:'170012'}]);
  assert.deepEqual((await admin.query('SELECT version FROM crm.schema_version')).rows,[{version:10}]);
  assert.deepEqual((await admin.query(
    'SELECT NOT EXISTS(SELECT 1 FROM crm.entities) AND NOT EXISTS(SELECT 1 FROM crm.users) AS fresh',
  )).rows,[{fresh:true}]);

  const identities = await seed(admin);
  const owner = identities.get('client_admin');
  const ordinary = identities.get('user');
  const app = await NestFactory.create(FixtureModule, { bodyParser: false, logger: false, abortOnError: false });
  t.after(() => app.close());
  registerHttpBodyParsers(app, [entitiesRawRoute]);
  await t.test('startup rejects schema 9 and 11 and accepts precisely 10', async () => {
    const databaseService=app.get(DatabaseService);
    const { rows:[view] }=await admin.query("SELECT pg_get_viewdef('crm.schema_version'::regclass) AS sql");
    try {
      for (const version of [9,11]) {
        await admin.query('CREATE OR REPLACE VIEW crm.schema_version AS SELECT '+version+' AS version');
        await assert.rejects(databaseService.verifyStartup(),{reason:'startup_schema_incompatible'});
      }
    } finally {
      await admin.query('CREATE OR REPLACE VIEW crm.schema_version AS '+view.sql);
    }
  });
  await app.get(DatabaseService).verifyStartup();
  await app.listen(0,'127.0.0.1');
  const endpoint = new URL(await app.getUrl());
  const headersFor = actor => actor ? { Cookie: actor.cookie, Origin: publicOrigin, 'X-CRM-CSRF': actor.csrf } : {};
  const request = async ({ method='GET', path=ENTITIES_PATH, actor=owner, body, raw, extraHeaders={} }={}) => {
    const headers = { ...headersFor(actor), ...extraHeaders };
    if (body !== undefined || raw !== undefined) headers['Content-Type'] ??= 'application/json';
    const response = await fetch(new URL(path,endpoint),{
      method, headers, body: raw ?? (body !== undefined ? JSON.stringify(body) : undefined), signal: AbortSignal.timeout(17_000),
    });
    const text = await response.text();
    assert.equal(response.headers.get('cache-control'),'no-store');
    return { status:response.status, headers:response.headers, value:text ? JSON.parse(text) : undefined, bytes:Buffer.byteLength(text) };
  };
  const expectError = async (input,status,code) => {
    const result = await request(input);
    assert.deepEqual([result.status,result.value?.error?.code],[status,code]);
    assert.deepEqual(Object.keys(result.value),['error']);
    return result.value.error;
  };
  const create = (name,code,description) => request({method:'POST',body:{name,code,description}});
  const path = id => ENTITIES_PATH+'/'+id;
  const patch = (id,body) => request({method:'PATCH',path:path(id),body});
  const remove = id => request({method:'DELETE',path:path(id)});
  await t.test('DDE live records, defaults, projection, permissions and constructor integration', async () => {
    const {value: entity} = await create('Record fixture','dde_fixture');
    const records = path(entity.id)+'/records';
    const fields = path(entity.id)+'/fields';
    const addField = async (name, code, properties) => {
      const {status,value} = await request({method:'POST',path:fields,body:{name,code,type:'string',...properties}});
      assert.equal(status,201);
      return value.id;
    };
    const first = await addField('Title','title',{defaultValue:'Default'});
    const second = await addField('Notes','notes',{isMultiline:true});
    const post = (body, actor=owner) => request({method:'POST',path:records,body,actor});
    await expectError({path:records,actor:null},401,'session_required');
    await expectError({path:records,actor:ordinary},403,'permission_denied');
    await expectError({method:'POST',path:records,raw:'{"fieldValues":{"same":1,"same":2}}'},400,'duplicate_field');
    await expectError({path:records+'?page=01'},400,'validation_failed');
    await expectError({path:records+'?fieldIds='+randomUUID()},400,'validation_failed');
    await expectError({path:records+'/2147483648'},400,'invalid_request');
    assert.deepEqual((await request({path:records+'?page=2147483647'})).value,
      {items:[],page:1,pageSize:25,total:0});
    const created = await post({fieldValues:{[second]:'  before\r\nafter  '},assignees:[ordinary.id,owner.id]});
    assert.deepEqual([created.status,created.headers.get('location')],[201,records+'/1']);
    const backing = records+'/1';
    assert.deepEqual(created.value.fieldValues,{[first]:'Default',[second]:'before\nafter'});
    assert.deepEqual(created.value.createdBy, {
      id:owner.id,lastName:'Synthetic',firstName:'Entity',middleName:null,status:'active',hasAvatar:false,
    });
    const p = (body) => request({method:'PATCH',path:backing,body});
    const noOp = await p({fieldValues:{[second]:'before\u2028after'},assignees:[owner.id,ordinary.id]});
    assert.deepEqual([noOp.status,noOp.value],[200,created.value]);
    const projected = await request({path:records+'?page=2147483647&pageSize=10&fieldIds='+second+','+first});
    assert.deepEqual([projected.value.page,projected.value.pageSize,projected.value.total],[1,10,1]);
    assert.deepEqual(Object.keys(projected.value.items[0].fieldValues),[first,second]);
    assert.deepEqual((await request({path:records})).value.items[0].fieldValues,{});
    await admin.query("UPDATE crm.users SET status='disabled' WHERE id=$1",[ordinary.id]);
    try {
      assert.equal((await p({fieldValues:{[first]:null},assignees:[ordinary.id,owner.id]})).status,200);
      await expectError({method:'POST',path:records,body:{assignees:[ordinary.id]}},422,'validation_failed');
      const detail = await request({path:backing});
      assert.equal(detail.value.fieldValues[first],null);
      assert.equal(detail.value.assignees.find(user=>user.id===ordinary.id).status,'disabled');
    } finally {
      await admin.query("UPDATE crm.users SET status='active' WHERE id=$1",[ordinary.id]);
    }
    const next = await Promise.all([post({}),post({})]);
    assert.deepEqual(next.map(result=>result.status),[201,201]);
    assert.deepEqual(next.map(result=>result.value.id).sort(),[2,3]);
    await expectError({method:'DELETE',path:path(entity.id)},409,'entity_has_records');
    const timestamps = (await admin.query('SELECT updated_at,updated_by FROM crm.entity_records WHERE entity_id=$1 AND id=1',[entity.id])).rows;
    await admin.query(`UPDATE crm.entity_records SET state='deleted',deleted_at=clock_timestamp(),deleted_by=$2
      WHERE entity_id=$1 AND id=1`,[entity.id,owner.id]);
    await expectError({path:backing},404,'record_not_found');
    await expectError({method:'PATCH',path:fields+'/'+second,body:{isMultiline:false}},409,'field_multiline_conflict');
    assert.equal((await request({method:'DELETE',path:fields+'/'+second})).status,204);
    assert.deepEqual((await admin.query('SELECT field_values, updated_at,updated_by FROM crm.entity_records WHERE entity_id=$1 AND id=1',[entity.id])).rows,
      [{...timestamps[0],field_values:{}}]);
    await admin.query("UPDATE crm.entities SET last_record_id=2147483646 WHERE id=$1",[entity.id]);
    assert.equal((await post({})).value.id,2147483647);
    await expectError({method:'POST',path:records,body:{}},409,'record_id_exhausted');
    await admin.query(`UPDATE crm.entity_records SET state='purged',created_at=NULL,updated_at=NULL,created_by=NULL,
      updated_by=NULL,deleted_at=NULL,deleted_by=NULL,field_values=NULL WHERE entity_id=$1`,[entity.id]);
    assert.equal((await remove(entity.id)).status,204);
    assert.equal((await admin.query('SELECT 1 FROM crm.entity_record_assignees WHERE entity_id=$1',[entity.id])).rowCount,0);
  });
  await t.test('DDE resource budgets and complete card after metadata and employee growth', async fixture => {
    const limit = 4_194_304;
    const {value: entity} = await create('Record budget fixture','dde_budget_fixture');
    fixture.after(async () => {
      await admin.query('DELETE FROM crm.entity_records WHERE entity_id=$1',[entity.id]);
      await admin.query('DELETE FROM crm.entities WHERE id=$1',[entity.id]);
    });
    const records = path(entity.id)+'/records';
    const values = {};
    for (let n=0;n<104;n++) values[randomUUID()] = '😀'.repeat(10_000);
    const last = randomUUID();
    const metadata = [...Object.keys(values),last];
    await admin.query(`
      INSERT INTO crm.entity_custom_fields(id,entity_id,code,name,name_key,type)
      SELECT id,$1,'budget_'||n,'Budget '||n,'budget '||n,'string' FROM unnest($2::uuid[]) WITH ORDINALITY AS f(id,n)`,
    [entity.id,metadata]);
    const bytes = object=>Buffer.byteLength(JSON.stringify(object));
    const postBody = JSON.stringify({fieldValues:values});
    for (const extra of [-1,0]) {
      const {status} = await request({method:'POST',path:records,raw:postBody+' '.repeat(limit+extra-Buffer.byteLength(postBody))});
      assert.equal(status,201);
    }
    const oversized = unfinished(owner,'POST',records,{'Content-Length':String(limit+1)});
    try {
      const {status,value} = await oversized.finished;
      assert.deepEqual([status,value.error.code],[413,'payload_too_large']);
    } finally {
      oversized.client.destroy();
    }
    for (const [method, target, payload] of [
      ['POST', records, {}],
      ['PATCH', records+'/1', {fieldValues:{[last]:'Must not be saved'}}],
    ]) {
      const body = JSON.stringify(payload).padEnd(limit+1);
      const reply = await new Promise((resolve,reject) => {
        const client = httpRequest(new URL(target,endpoint),{
          method,agent:false,headers:{...headersFor(owner),'Content-Type':'application/json','Content-Length':body.length},
        },response=>{
          let data='';
          response.setEncoding('utf8');
          response.on('data',chunk=>{data+=chunk;});
          response.on('end',()=>resolve([response.statusCode,JSON.parse(data)]));
          response.on('error',reject);
        });
        client.on('error',reject);
        client.setTimeout(8000,()=>client.destroy(Error('Timed out waiting for 413')));
        client.end(body);
      });
      assert.deepEqual(reply,[413,{error:{code:'payload_too_large'}}]);
    }
    const pipelined = await new Promise((resolve,reject) => {
      const socket=createConnection({host:endpoint.hostname,port:Number(endpoint.port)});
      const headers=Object.entries(headersFor(owner)).map(([key,value])=>key+': '+value+'\r\n').join('');
      const postHead='POST '+records+' HTTP/1.1\r\nHost: '+endpoint.host+'\r\n'+headers+
        'Content-Type: application/json\r\nContent-Length: ';
      let raw='';
      socket.setEncoding('utf8');
      socket.on('data',data=>{raw+=data;});
      socket.on('error',reject);
      socket.on('close',()=>resolve(raw));
      socket.setTimeout(8000,()=>socket.destroy(Error('Timed out waiting for close after 413')));
      socket.on('connect',()=>{
        socket.write(postHead+(limit+1)+'\r\n\r\n'+'{}'.padEnd(limit+1)+postHead+'2\r\n\r\n{}');
      });
    });
    assert.match(pipelined,/^HTTP\/1\.1 413 /);
    assert.equal(pipelined.match(/HTTP\/1\.1 /g).length,1);
    const {rows:[unchanged]}=await admin.query(`
      SELECT count(*)::int AS total, count(*) FILTER (WHERE field_values ? $2::text)::int AS changed
      FROM crm.entity_records WHERE entity_id=$1`,[entity.id,last]);
    assert.deepEqual(unchanged,{total:2,changed:0});
    const record = records+'/1';
    const setTail = length => ({fieldValues:{[last]:'😀'.repeat(Math.floor(length/4))+'a'.repeat(length%4)}});
    const tailBytes = limit-bytes({...values,[last]:''});
    assert.ok(tailBytes>0);
    for (const delta of [-1,0]) {
      const body=setTail(tailBytes+delta);
      const result=await request({method:'PATCH',path:record,body});
      assert.equal(result.status,200);
      assert.equal(bytes(result.value.fieldValues),limit+delta);
      assert.ok(result.bytes>limit);
    }
    await expectError({method:'PATCH',path:record,body:setTail(tailBytes+1)},409,'record_limit_exceeded');
    const added = await request({method:'POST',path:path(entity.id)+'/fields',
      body:{name:'Later field',code:'later_field',type:'string'}});
    assert.equal(added.status,201);
    const old = await request({path:record});
    await admin.query("UPDATE crm.users SET first_name='Expanded name' WHERE id=$1",[owner.id]);
    try {
      const card = await request({path:record});
      assert.equal(card.status,200);
      assert.equal(card.value.fieldValues[added.value.id],null);
      assert.equal(card.value.createdBy.firstName,'Expanded name');
      assert.ok(card.bytes>old.bytes && card.bytes>limit);
      assert.equal(bytes({...values,[last]:card.value.fieldValues[last]}),limit);
    } finally {
      await admin.query("UPDATE crm.users SET first_name='Entity' WHERE id=$1",[owner.id]);
    }
    assert.equal((await request({method:'PATCH',path:records+'/2',body:setTail(tailBytes)})).status,200);
    await admin.query(`INSERT INTO crm.entity_records
      (entity_id,id,state,created_at,updated_at,created_by,updated_by,field_values)
      SELECT entity_id,new_id,state,created_at,updated_at,created_by,updated_by,field_values
      FROM crm.entity_records CROSS JOIN generate_series(3,5) AS new_id WHERE entity_id=$1 AND id=1`,[entity.id]);
    await admin.query(`INSERT INTO crm.entity_record_assignees
      SELECT $1,id,$2 FROM generate_series(3,5) AS id`,[entity.id,owner.id]);
    const query='fieldIds='+metadata.join(',');
    await expectError({path:records+'?'+query},409,'record_list_limit_exceeded');
    for (const size of [4095,4096,4097]) {
      const suffix = size%2 ? '&page=11' : '&page=1';
      let escape = (size-query.length-suffix.length)/2;
      const expanded = 'fieldIds='+metadata.join(',').replace(/[0-9a-f]/g, char =>
        escape-- > 0 ? '%'+char.charCodeAt(0).toString(16) : char)+suffix;
      assert.equal(Buffer.byteLength(expanded),size);
      await expectError({path:records+'?'+expanded},size>4096?400:409,
        size>4096?'validation_failed':'record_list_limit_exceeded');
    }
    await admin.query("DELETE FROM crm.entity_records WHERE entity_id=$1 AND id=5",[entity.id]);
    const items = [];
    for (const id of [4,3,2,1]) {
      const {value} = await request({path:records+'/'+id});
      delete value.fieldValues[added.value.id];
      items.push(value);
    }
    const serialized = bytes({items,page:1,pageSize:25,total:4});
    const data = items[0].fieldValues;
    const original = data[last];
    // At most a few kilobytes must be removed from a 4 MiB record.
    const excess = serialized - 16_777_216;
    assert.ok(excess>0 && excess<Buffer.byteLength(original));
    for (const delta of [-1,0,1]) {
      const keep = Buffer.byteLength(original)-excess+delta;
      const adjusted = '😀'.repeat(Math.floor(keep/4))+'a'.repeat(keep%4);
      await admin.query(`UPDATE crm.entity_records SET field_values=jsonb_set(field_values,ARRAY[$2::text],to_jsonb($3::text))
        WHERE entity_id=$1 AND id=4`,[entity.id,last,adjusted]);
      if (delta===1) await expectError({path:records+'?'+query},409,'record_list_limit_exceeded');
      else {
        const page = await request({path:records+'?'+query});
        assert.deepEqual([page.status,page.bytes,page.value.items.length],[200,16_777_216+delta,4]);
      }
    }
    const eligible = metadata.slice(0,5).join(',');
    const reduced = await request({path:records+'?fieldIds='+eligible+'&pageSize=10'});
    assert.deepEqual([reduced.status,reduced.value.pageSize,reduced.value.total],[200,10,4]);
    assert.equal(Object.keys(reduced.value.items[0].fieldValues).length,5);
  });
  await t.test('DDE returns every assignee with stale and refreshed PostgreSQL statistics', async fixture => {
    const {value: entity} = await create('Record roster fixture','dde_roster_fixture');
    const records=path(entity.id)+'/records';
    const prefix='dde-roster-fixture-';
    fixture.after(async () => {
      await admin.query('DELETE FROM crm.entity_records WHERE entity_id=$1',[entity.id]);
      await admin.query('DELETE FROM crm.entities WHERE id=$1',[entity.id]);
      await admin.query("DELETE FROM crm.users WHERE login LIKE $1",[prefix+'%']);
      for (const table of ['crm.users','crm.entity_records','crm.entity_record_assignees']) {
        await admin.query('ALTER TABLE '+table+' RESET (autovacuum_enabled)');
      }
    });
    for (const table of ['crm.users','crm.entity_records','crm.entity_record_assignees']) {
      await admin.query('ALTER TABLE '+table+' SET (autovacuum_enabled=false)');
    }
    const created=await Promise.all([1,2].map(()=>request({method:'POST',path:records,body:{}})));
    assert.deepEqual(created.map(result=>result.status),[201,201]);
    await admin.query('ANALYZE crm.users; ANALYZE crm.entity_records; ANALYZE crm.entity_record_assignees');
    const {rows: users}=await admin.query(`
      INSERT INTO crm.users (id,login,last_name,first_name,middle_name,email,password_hash,role)
      SELECT gen_random_uuid(),$1||n,repeat(chr(128578),100),repeat(chr(128578),100),
        repeat(chr(128578),100),$1||n||'@example.invalid','synthetic hash','user'
      FROM generate_series(1,16000) n
      RETURNING id, login`,[prefix]);
    const rosters=[users.filter(u=>Number(u.login.slice(prefix.length))<=8000),users];
    for (const [i, roster] of rosters.entries()) {
      await admin.query(`
        INSERT INTO crm.entity_record_assignees (entity_id,record_id,user_id)
        SELECT $1,$2,id FROM unnest($3::uuid[]) AS u(id)`,
      [entity.id,i+1,roster.map(user=>user.id)]);
    }
    for (const refresh of [false,true]) {
      if (refresh) await admin.query('ANALYZE crm.users; ANALYZE crm.entity_record_assignees');
      for (const [i, roster] of rosters.entries()) {
        const card=await request({path:records+'/'+(i+1)});
        assert.equal(card.status,200);
        assert.ok(card.bytes>4_194_304);
        assert.deepEqual(card.value.assignees.map(user=>user.id),[owner.id,...roster.map(user=>user.id)].sort());
        assert.equal(card.value.assignees.find(user=>user.id!==owner.id).firstName,'🙂'.repeat(100));
        fixture.diagnostic(`${roster.length+1} assignees, ${refresh?'refreshed':'stale'} statistics, ${card.bytes} bytes`);
      }
    }
  });
  function unfinished(actor, method, url, headers={}, body='{"name":') {
    let client;
    const finished = new Promise((resolve,reject) => {
      client = httpRequest(new URL(url,endpoint),{
        method,agent:false,headers:{...headersFor(actor),'Content-Type':'application/json','Content-Length':'1024',...headers},
      },response=>{
        response.setEncoding('utf8');
        let data='';
        response.on('data',chunk=>{data+=chunk;});
        response.on('end',()=>resolve({status:response.statusCode,value:JSON.parse(data)}));
        response.on('error',reject);
      });
      client.on('error',reject);
      client.setTimeout(8000,()=>client.destroy(Error('Timed out waiting for early response')));
      client.write(body);
    });
    return {client,finished};
  }
  async function waitForLock(blocker, pattern) {
    const pid=(await blocker.query('SELECT pg_backend_pid() AS pid')).rows[0].pid;
    await until(async () => (await admin.query(
      'SELECT EXISTS(SELECT FROM pg_stat_activity WHERE $1::integer=ANY(pg_blocking_pids(pid)) AND query LIKE $2) AS blocked',[pid,pattern],
    )).rows[0].blocked, 'entity SQL lock');
  }
  await t.test('DDE assignment waits for status, and uncertain COMMIT never repeats a write', async fixture => {
    const {value: entity} = await create('Record lock fixture','dde_lock_fixture');
    const records=path(entity.id)+'/records';
    fixture.after(async () => {
      await admin.query('DELETE FROM crm.entity_records WHERE entity_id=$1',[entity.id]);
      await admin.query('DELETE FROM crm.entities WHERE id=$1',[entity.id]);
    });
    const post = assignees => request({method:'POST',path:records,body:assignees?{assignees}:{}});
    const blocker=await connectAdmin();
    let pending;
    try {
      await blocker.query('BEGIN');
      await blocker.query("UPDATE crm.users SET status='disabled' WHERE id=$1",[ordinary.id]);
      pending=post([ordinary.id]);
      await waitForLock(blocker,'%FROM crm.users%ORDER BY id FOR SHARE%');
      await blocker.query('COMMIT');
      const refused=await pending;
      assert.deepEqual([refused.status,refused.value.error.code],[422,'validation_failed']);
    } finally {
      await blocker.query('ROLLBACK');
      await blocker.end();
      await pending?.catch(()=>{});
      await admin.query("UPDATE crm.users SET status='active' WHERE id=$1",[ordinary.id]);
    }
    const original=pg.Client.prototype.query;
    for (const committed of [false,true]) {
      let attempts=0;
      pg.Client.prototype.query=function(sql,...args){
        if (this.user==='crm_app' && sql==='COMMIT') {
          attempts++;
          return original.call(this,committed?'COMMIT':'ROLLBACK',...args).then(()=>{
            const error=new Error('Synthetic loss of COMMIT confirmation');
            error.code='08006';
            throw error;
          });
        }
        return original.call(this,sql,...args);
      };
      try {
        await expectError({method:'POST',path:records,body:{}},503,'record_outcome_unknown');
      } finally {
        pg.Client.prototype.query=original;
      }
      assert.equal(attempts,1);
      const page=await request({path:records});
      assert.equal(page.value.total,Number(committed));
      const {rows:[row]}=await admin.query('SELECT last_record_id FROM crm.entities WHERE id=$1',[entity.id]);
      assert.equal(row.last_record_id,Number(committed));
    }
    for (let n=0;n<9;n++) assert.equal((await post()).status,201);
    const firstBatch=Promise.withResolvers();
    const nextBatch=Promise.withResolvers();
    let captured=false;
    pg.Client.prototype.query=function(sql,...args){
      const result=original.call(this,sql,...args);
      if (this.user!=='crm_app' || sql!=='FETCH FORWARD 16 FROM dde_result' || captured) return result;
      captured=true;
      return result.then(async batch=>{
        firstBatch.resolve();
        await nextBatch.promise;
        return batch;
      });
    };
    const frozen=request({path:records});
    try {
      await Promise.race([firstBatch.promise,frozen.then(()=>assert.fail('Page finished before the first fetch was paused'))]);
      assert.equal((await post()).status,201);
    } finally {
      pg.Client.prototype.query=original;
      nextBatch.resolve();
    }
    const before=(await frozen).value;
    const after=(await request({path:records})).value;
    assert.deepEqual([before.total,before.items.map(item=>item.id)],
      [10,[10,9,8,7,6,5,4,3,2,1]]);
    assert.deepEqual([after.total,after.items[0].id],[11,11]);
  });

  await t.test('authorization and transport fail closed before reading unfinished writes', async () => {
    await expectError({actor:null},401,'session_required');
    await expectError({actor:ordinary},403,'permission_denied');
    for (const [actor,headers,status,code] of [
      [null,{},401,'session_required'],[ordinary,{},403,'permission_denied'],
      [owner,{'X-CRM-CSRF':'bad'},403,'csrf_invalid'],
      [owner,{Origin:'https://other.invalid'},403,'request_rejected'],
    ]) {
      const pending=unfinished(actor,'POST',ENTITIES_PATH,headers);
      try {
        const response=await pending.finished;
        assert.deepEqual([response.status,response.value.error.code],[status,code]);
      } finally {pending.client.destroy();}
    }
    const method=await request({method:'PUT'});
    assert.deepEqual([method.status,method.headers.get('allow'),method.value.error.code],[405,'GET, POST','method_not_allowed']);
    await expectError({path:ENTITIES_PATH+'/'},400,'invalid_request');
    await expectError({path:ENTITIES_PATH+'?page=01'},400,'invalid_request');
    await expectError({method:'POST',raw:'{"name":"a","name":"b","code":"a"}'},400,'duplicate_field');
    await expectError({method:'POST',raw:Buffer.from([0xc3,0x28])},400,'invalid_json');
    await expectError({method:'POST',raw:' '.repeat(32_769)},413,'payload_too_large');
    await expectError({method:'POST',raw:'{"name":"a","code":"a"}',extraHeaders:{'Content-Type':'text/plain'}},415,'unsupported_media_type');
    const pending=unfinished(owner,'POST',ENTITIES_PATH);
    try {
      const response=await pending.finished;
      assert.deepEqual([response.status,response.value.error.code],[408,'request_timeout']);
    } finally {pending.client.destroy();}
  });

  let id;
  await t.test('CRUD, exact code lookup, pagination, normalized no-op and cascade', async () => {
    assert.deepEqual((await request()).value,{items:[],page:1,pageSize:25,total:0});
    const result=await create('  Équipe  ','equipe','Line 1\r\nLine 2');
    assert.equal(result.status,201);
    id=result.value.id;
    assert.equal(result.headers.get('location'),path(id));
    assert.deepEqual(Object.keys(result.value).sort(),['code','description','id','name','systemFields']);
    assert.equal(result.value.description,'Line 1\nLine 2');
    assert.deepEqual(result.value.systemFields.map(({key,name,type})=>[key,name,type]),[
      ['id','ID','integer'],['created_at','Дата создания','timestamptz'],['updated_at','Дата изменения','timestamptz'],
      ['created_by','Кем создана','user_uuid'],['updated_by','Кем изменена','user_uuid'],['assignees','Ответственный','user_uuid_list'],
    ]);
    assert.deepEqual((await request({path:path(id)})).value,result.value);
    const xmin=async()=> (await admin.query('SELECT xmin::text FROM crm.entities WHERE id=$1',[id])).rows[0].xmin;
    const initial=await xmin();
    assert.equal((await patch(id,{name:'E\u0301quipe',description:'Line 1\rLine 2'})).status,200);
    assert.equal(await xmin(),initial);
    assert.equal((await patch(id,{description:null})).value.description,null);
    assert.deepEqual(await expectError({method:'PATCH',path:path(id),body:{code:'other'}},422,'validation_failed'),
      {code:'validation_failed',fields:[{field:'code',code:'immutable'}]});
    for (let n=0;n<11;n++) assert.equal((await create('Entity '+n.toString().padStart(2,'0'),'item_'+n)).status,201);
    const last=(await request({path:ENTITIES_PATH+'?page=2147483647&pageSize=10'})).value;
    assert.deepEqual([last.page,last.pageSize,last.total,last.items.length],[2,10,12,2]);
    assert.deepEqual(last.items.map(entity=>entity.code),['item_10','equipe']);
    assert.deepEqual((await request({path:ENTITIES_PATH+'?code=equipe&page=2&pageSize=10'})).value,
      {items:[{id,code:'equipe',name:'Équipe'}],page:1,pageSize:10,total:1});
  });

  await t.test('database conflicts and rollback of partly created metadata', async () => {
    for (const [a,b,code] of [
      [['Conflict A','same_code'],['Conflict B','same_code'],'entity_code_conflict'],
      [['Straße','street_a'],['STRASSE','street_b'],'entity_name_conflict'],
    ]) {
      const results=await Promise.all([create(...a),create(...b)]);
      assert.deepEqual(results.map(x=>x.status).sort(),[201,409]);
      assert.deepEqual(results.find(x=>x.status===409).value,{error:{code}});
    }
    await admin.query("CREATE FUNCTION crm.e8_test_fail() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN IF NEW.system_key='assignees' THEN RAISE EXCEPTION 'fixture failure'; END IF; RETURN NEW; END $$");
    await admin.query('CREATE TRIGGER e8_test_fail BEFORE INSERT ON crm.entity_system_fields FOR EACH ROW EXECUTE FUNCTION crm.e8_test_fail()');
    try {
      const before=(await admin.query('SELECT count(*)::int AS count FROM crm.entity_system_fields')).rows;
      await expectError({method:'POST',body:{name:'Atomic fixture',code:'atomic_fixture'}},500,'entity_operation_failed');
      assert.deepEqual((await admin.query('SELECT id FROM crm.entities WHERE code=$1',['atomic_fixture'])).rows,[]);
      assert.deepEqual((await admin.query('SELECT count(*)::int AS count FROM crm.entity_system_fields')).rows,before);
    } finally {
      await admin.query('DROP TRIGGER e8_test_fail ON crm.entity_system_fields; DROP FUNCTION crm.e8_test_fail()');
    }
  });

  await t.test('concurrent PATCH preserves independent fields and DELETE cascades', async () => {
    const result=await Promise.all([patch(id,{name:'Changed title'}),patch(id,{description:'Changed description'})]);
    assert.deepEqual(result.map(x=>x.status),[200,200]);
    const entity=(await request({path:path(id)})).value;
    assert.deepEqual([entity.name,entity.description],['Changed title','Changed description']);
    const outcome=await Promise.all([patch(id,{name:'Last update'}),remove(id)]);
    assert.ok([200,404].includes(outcome[0].status));
    assert.deepEqual([outcome[1].status,outcome[1].value],[204,undefined]);
    await expectError({path:path(id)},404,'entity_not_found');
    await expectError({method:'DELETE',path:path(id)},404,'entity_not_found');
    assert.deepEqual((await admin.query('SELECT id FROM crm.entity_system_fields WHERE entity_id=$1',[id])).rows,[]);
    const recreated=await create('Équipe','equipe');
    assert.equal(recreated.status,201);
    assert.notEqual(recreated.value.id,id);
    id=recreated.value.id;
  });

  await t.test('lock timeout and client disconnect leave no late mutation or idle transaction', async () => {
    const blocker=await connectAdmin();
    try {
      await blocker.query('BEGIN');
      await blocker.query('SELECT id FROM crm.entities WHERE id=$1 FOR UPDATE',[id]);
      await expectError({method:'PATCH',path:path(id),body:{name:'Timeout must not write'}},503,'entities_unavailable');
      let client;
      const disconnected = new Promise(resolve => {
        const body=JSON.stringify({name:'Disconnected must not write'});
        client=httpRequest(new URL(path(id),endpoint),{
          method:'PATCH', agent:false, headers:{...headersFor(owner),'Content-Type':'application/json','Content-Length':Buffer.byteLength(body)},
        });
        client.on('error',resolve);
        client.on('response',response=>{response.resume();resolve(new Error('Unexpected HTTP response '+response.statusCode));});
        client.end(body);
      });
      try {
        await waitForLock(blocker,'%SELECT name, name_key%FOR UPDATE%');
        client.destroy();
        assert.equal((await disconnected).code,'ECONNRESET');
        await until(async ()=>(await admin.query(
          "SELECT NOT EXISTS(SELECT FROM pg_stat_activity WHERE datname=current_database() AND usename='crm_app' AND state<>'idle') AS cleared",
        )).rows[0].cleared,'cancelled SQL lease');
      } finally {client.destroy();}
    } finally {
      await blocker.query('ROLLBACK');
      await blocker.end();
    }
    assert.equal((await request({path:path(id)})).value.name,'Équipe');
  });

  await t.test('lost COMMIT confirmation is 503, committed state remains readable', async () => {
    const original=pg.Client.prototype.query;
    let injected=false;
    // The real COMMIT completes on PostgreSQL. Lose the reply to DatabaseService at the driver boundary.
    pg.Client.prototype.query=function (sql,...args) {
      const result=original.call(this,sql,...args);
      if (sql!=='COMMIT' || this.user!=='crm_app' || injected) return result;
      injected=true;
      return result.then(()=>{throw Object.assign(new Error('Simulated dropped COMMIT response'),{code:'ECONNRESET'});});
    };
    try {
      await expectError({method:'POST',body:{name:'Uncertain fixture',code:'uncertain_fixture'}},503,'entity_outcome_unknown');
      assert.equal(injected,true);
    } finally {pg.Client.prototype.query=original;}
    assert.equal((await request({path:ENTITIES_PATH+'?code=uncertain_fixture'})).value.total,1);
  });

  const fieldPath = (entityId, fieldId) => path(entityId)+'/fields'+(fieldId ? '/'+fieldId : '');
  const createField = (entityId, name, code, settings = {}) =>
    request({method:'POST',path:fieldPath(entityId),body:{name,code,type:'string',...settings}});
  const patchField = (entityId, fieldId, body) => request({method:'PATCH',path:fieldPath(entityId,fieldId),body});

  await t.test('FIELD-01 protected routes, transport and strict JSON', async () => {
    const collection=fieldPath(id), detail=fieldPath(id,randomUUID());
    await expectError({path:collection,actor:null},401,'session_required');
    await expectError({path:detail,actor:ordinary},403,'permission_denied');
    for (const [url,allow] of [[collection,'GET, POST'],[detail,'GET, PATCH, DELETE']]) {
      const result=await request({method:'PUT',path:url});
      assert.deepEqual([result.status,result.headers.get('allow'),result.value.error.code],[405,allow,'method_not_allowed']);
      for (const invalid of [url+'/',url+'?page=1',url.replace('/fields','/%66ields'),url.toUpperCase()]) {
        await expectError({path:invalid},400,'invalid_request');
      }
    }
    for (const [actor,headers,status,code] of [
      [null,{},401,'session_required'],[ordinary,{},403,'permission_denied'],
      [owner,{'X-CRM-CSRF':'bad'},403,'csrf_invalid'],
      [owner,{Origin:'https://other.invalid'},403,'request_rejected'],
      [owner,{'Sec-Fetch-Site':'cross-site'},403,'request_rejected'],
      [owner,{'Content-Length':'131073'},413,'payload_too_large'],
    ]) {
      const pending=unfinished(actor,'POST',collection,headers);
      try { assert.deepEqual(await pending.finished,{status,value:{error:{code}}}); }
      finally { pending.client.destroy(); }
    }
    const timeout=unfinished(owner,'PATCH',detail);
    try { assert.deepEqual(await timeout.finished,{status:408,value:{error:{code:'request_timeout'}}}); }
    finally { timeout.client.destroy(); }
    for (const [raw,status,code] of [
      ['{"type":"string","type":"string"}',400,'duplicate_field'],
      ['{"defaultValue":{"x":1,"\\u0078":2}}',400,'duplicate_field'],
      [Buffer.from([0xc3,0x28]),400,'invalid_json'],
      ['[]',400,'invalid_request'],
      [' '.repeat(131_073),413,'payload_too_large'],
    ]) await expectError({method:'POST',path:collection,raw},status,code);
    const stream=async function* () { yield Buffer.alloc(65536,32); yield Buffer.alloc(65537,32); };
    const response=await fetch(new URL(collection,endpoint),{
      method:'POST',headers:{...headersFor(owner),'Content-Type':'application/json'},
      body:stream(),duplex:'half',signal:AbortSignal.timeout(8000),
    });
    assert.deepEqual([response.status,await response.json()],[413,{error:{code:'payload_too_large'}}]);
    await expectError({method:'POST',path:collection,body:{name:'A'},extraHeaders:{'Content-Encoding':'gzip'}},415,'unsupported_media_type');
    await expectError({method:'DELETE',path:detail,body:{}},400,'invalid_request');
    const json=JSON.stringify({name:'At body boundary',code:'body_boundary',type:'string'});
    assert.equal((await request({method:'POST',path:collection,raw:json.padEnd(131_072)})).status,201);
  });

  await t.test('FIELD-01 DTOs, belongs to parent, normalized no-op and ENTITY-01 compatibility', async () => {
    const left=(await create('Fields A','fields_a')).value, right=(await create('Fields B','fields_b')).value;
    const collection=fieldPath(left.id);
    const keys=(await admin.query('SELECT system_key,name_key FROM crm.entity_system_fields WHERE entity_id=$1',[left.id])).rows;
    assert.deepEqual(Object.fromEntries(keys.map(row=>[row.system_key,row.name_key])),{
      id:'id',created_at:'дата создания',updated_at:'дата изменения',
      created_by:'кем создана',updated_by:'кем изменена',assignees:'ответственный',
    });
    const system=left.systemFields.map(({key,...field})=>({ ...field, code:key, isRequired:true }));
    assert.deepEqual((await request({path:collection})).value,{systemFields:system,customFields:[]});
    for (const field of system) {
      const detail=fieldPath(left.id,field.id);
      assert.deepEqual((await request({path:detail})).value,{...field,isSystem:true});
      await expectError({method:'DELETE',path:detail},409,'system_field_delete_forbidden');
      await expectError({method:'PATCH',path:detail,body:{isRequired:false}},422,'validation_failed');
      const renamed=await patchField(left.id,field.id,{name:'Renamed '+field.code});
      assert.deepEqual(renamed.value,{...field,name:'Renamed '+field.code,isSystem:true});
    }
    assert.deepEqual((await request({path:path(left.id)})).value.systemFields.map(({key,name})=>[key,name]),
      system.map(field=>[field.code,'Renamed '+field.code]));
    const result=await createField(left.id,'  Équipe ','choice');
    assert.equal(result.status,201);
    const detail=fieldPath(left.id,result.value.id);
    assert.equal(result.headers.get('location'),detail);
    assert.deepEqual(result.value,{id:result.value.id,name:'Équipe',code:'choice',type:'string',
      isRequired:false,isSystem:false,defaultValue:null,isMultiline:false});
    assert.deepEqual((await request({path:detail})).value,result.value);
    await expectError({path:fieldPath(right.id,result.value.id)},404,'field_not_found');
    await expectError({path:fieldPath(randomUUID(),result.value.id)},404,'entity_not_found');
    await expectError({method:'PATCH',path:detail,body:{}},400,'invalid_request');
    await expectError({method:'PATCH',path:detail,body:{type:'string'}},422,'validation_failed');
    await expectError({method:'PATCH',path:detail,body:{extra:1}},400,'invalid_request');
    const xmin=async()=> (await admin.query('SELECT xmin::text FROM crm.entity_custom_fields WHERE id=$1',[result.value.id])).rows[0].xmin;
    const before=await xmin();
    assert.deepEqual((await patchField(left.id,result.value.id,{name:' E\u0301quipe ',defaultValue:'\u00a0'})).value,result.value);
    assert.equal(await xmin(),before);
    assert.equal((await patchField(left.id,result.value.id,{name:'ÉQUIPE'})).value.name,'ÉQUIPE');
    assert.notEqual(await xmin(),before);
    assert.equal((await patchField(left.id,result.value.id,{isMultiline:true,defaultValue:' A\r\nB\u2028C '})).value.defaultValue,'A\nB\nC');
    await expectError({method:'PATCH',path:detail,body:{isMultiline:false}},422,'validation_failed');
    const updated=await patchField(left.id,result.value.id,{isMultiline:false,defaultValue:null});
    assert.deepEqual([updated.value.isMultiline,updated.value.defaultValue],[false,null]);
    const second=await createField(left.id,'Second','later',{isRequired:true});
    assert.equal(second.status,201);
    assert.deepEqual((await request({path:collection})).value.customFields,[
      {id:result.value.id,name:'ÉQUIPE',code:'choice',type:'string',isRequired:false},
      {id:second.value.id,name:'Second',code:'later',type:'string',isRequired:true},
    ]);
    assert.equal((await request({method:'DELETE',path:detail})).status,204);
    await expectError({path:detail},404,'field_not_found');
    const reused=await createField(left.id,'Choice reused','choice');
    assert.equal(reused.status,201);
    assert.notEqual(reused.value.id,result.value.id);
    assert.equal((await remove(left.id)).status,204);
    assert.equal((await admin.query('SELECT id FROM crm.entity_custom_fields WHERE entity_id=$1',[left.id])).rowCount,0);
  });

  await t.test('FIELD-01 concurrent uniqueness, latest state and uncertain COMMIT', async () => {
    const entity=(await create('Fields concurrent','fields_concurrent')).value;
    const entityId=entity.id, system=entity.systemFields[0].id;
    const results=await Promise.all([
      patchField(entityId,system,{name:'Straße'}),createField(entityId,'STRASSE','street'),
    ]);
    assert.equal(results.filter(x=>x.status===409).length,1);
    assert.deepEqual(results.find(x=>x.status===409).value,{error:{code:'field_name_conflict'}});
    const duplicate=await Promise.all([createField(entityId,'Café','sample'),createField(entityId,'Different','sample')]);
    assert.deepEqual(duplicate.map(x=>x.status).sort(),[201,409]);
    assert.equal(duplicate.find(x=>x.status===409).value.error.code,'field_code_conflict');
    const field=duplicate.find(x=>x.status===201).value;
    assert.deepEqual((await Promise.all([
      patchField(entityId,field.id,{name:'New label'}),patchField(entityId,field.id,{defaultValue:'Saved'}),
    ])).map(x=>x.status),[200,200]);
    const after=(await request({path:fieldPath(entityId,field.id)})).value;
    assert.deepEqual([after.name,after.defaultValue],['New label','Saved']);
    const original=pg.Client.prototype.query;
    let commits=0;
    pg.Client.prototype.query=function (sql,...args) {
      const result=original.call(this,sql,...args);
      if (sql!=='COMMIT' || this.user!=='crm_app') return result;
      commits++;
      return result.then(()=>{throw Object.assign(new Error('Synthetic lost confirmation'),{code:'ECONNRESET'});});
    };
    try {
      const lost=await patchField(entityId,field.id,{name:'Committed field'});
      assert.deepEqual([lost.status,lost.value],[503,{error:{code:'field_outcome_unknown'}}]);
      assert.equal(commits,1);
    } finally { pg.Client.prototype.query=original; }
    assert.equal((await request({path:fieldPath(entityId,field.id)})).value.name,'Committed field');
    const race=await Promise.all([createField(entityId,'Before removal','race'),remove(entityId)]);
    assert.ok([201,404].includes(race[0].status));
    assert.equal(race[1].status,204);
    assert.equal((await admin.query('SELECT id FROM crm.entity_custom_fields WHERE entity_id=$1',[entityId])).rowCount,0);
  });

  await t.test('FIELD-01 full list at 4 MiB and exact rollback for each overflowing mutation', async () => {
    const entity=(await create('Fields size','fields_size')).value;
    const entityId=entity.id, collection=fieldPath(entityId);
    const anchor=(await createField(entityId,'Anchor','anchor',{isRequired:true})).value;
    const limit=4_194_304;
    const initial=await request({path:collection});
    const summarySize=(code,name)=>1+Buffer.byteLength(JSON.stringify({
      id:'0'.repeat(36),name,code,type:'string',isRequired:true,
    }));
    const block='𐐀'.repeat(120);
    const regularSize=summarySize('list_0000000',block+'0000000');
    const padding=summarySize('tune_a','Tune A')+summarySize('tune_b','Tune B');
    const count=Math.floor((limit-initial.bytes-padding)/regularSize);
    const remainder=limit-initial.bytes-padding-count*regularSize;
    const extension=bytes=>'𐐀'.repeat(Math.floor(bytes/4))+'Q'.repeat(bytes%4);
    const tail=Math.min(300,remainder);
    await admin.query(`
      INSERT INTO crm.entity_custom_fields(id,entity_id,code,name,name_key,type,is_required)
      SELECT gen_random_uuid(),$1,'list_'||lpad(i::text,7,'0'),$2||lpad(i::text,7,'0'),
             $3||lpad(i::text,7,'0'),'string',true
      FROM generate_series(1,$4::int) i`,[entityId,block,block.toLowerCase(),count]);
    assert.equal((await createField(entityId,'Tune A'+extension(tail),'tune_a',{isRequired:true})).status,201);
    assert.equal((await createField(entityId,'Tune B'+extension(remainder-tail),'tune_b',{isRequired:true})).status,201);
    const boundary=await request({path:collection});
    assert.deepEqual([boundary.status,boundary.bytes,boundary.value.customFields.length],[200,limit,count+3]);
    for (const [fieldId,body] of [
      [anchor.id,{name:'Anchor!'}],[anchor.id,{isRequired:false}],[entity.systemFields[0].id,{name:'ID!'}],
    ]) await expectError({method:'PATCH',path:fieldPath(entityId,fieldId),body},409,'field_list_limit_exceeded');
    await expectError({method:'POST',path:collection,body:{name:'Over',code:'over',type:'string'}},409,'field_list_limit_exceeded');
    assert.deepEqual((await request({path:collection})).value,boundary.value);
    assert.equal((await patchField(entityId,anchor.id,{defaultValue:'Outside the list'})).status,200);
    assert.equal((await patchField(entityId,anchor.id,{name:'Ancho'})).status,200);
    const races=await Promise.all([
      patchField(entityId,anchor.id,{isRequired:false}),patchField(entityId,entity.systemFields[0].id,{name:'ID!'}),
    ]);
    assert.deepEqual(races.map(x=>x.status).sort(),[200,409]);
    assert.equal((await request({path:collection})).bytes,limit);
    await admin.query("UPDATE crm.entity_custom_fields SET name=name||'!' WHERE entity_id=$1 AND id=$2",[entityId,anchor.id]);
    await expectError({path:collection},409,'field_list_limit_exceeded');
    assert.equal((await remove(entityId)).status,204);
  });

  await t.test('FIELD-01 parent lock does not block reads, but times out writes and checks expiry after waiting', async () => {
    const entity=(await create('Fields locks','fields_locks')).value;
    const entityId=entity.id;
    const blocker=await connectAdmin();
    let pending;
    try {
      await blocker.query('BEGIN');
      await blocker.query('SELECT id FROM crm.entities WHERE id=$1 FOR UPDATE',[entityId]);
      assert.equal((await request({path:fieldPath(entityId)})).status,200);
      await expectError({method:'POST',path:fieldPath(entityId),body:{name:'Locked',code:'locked',type:'string'}},503,'fields_unavailable');
      await admin.query("UPDATE crm.auth_sessions SET expires_at=clock_timestamp()+interval '1 second' WHERE user_id=$1",[owner.id]);
      pending=createField(entityId,'Expired','expired');
      await waitForLock(blocker,'%SELECT name, name_key%FOR UPDATE%');
      await until(async ()=>(await admin.query(
        'SELECT expires_at<=clock_timestamp() AS elapsed FROM crm.auth_sessions WHERE user_id=$1',[owner.id],
      )).rows[0].elapsed,'session expiry at the database');
      await blocker.query('COMMIT');
      const expired=await pending;
      assert.deepEqual([expired.status,expired.value],[401,{error:{code:'session_required'}}]);
      assert.equal((await admin.query('SELECT id FROM crm.entity_custom_fields WHERE entity_id=$1',[entityId])).rowCount,0);
    } finally {
      await blocker.query('ROLLBACK');
      await blocker.end();
      await pending?.catch(()=>{});
      await admin.query("UPDATE crm.auth_sessions SET expires_at=clock_timestamp()+interval '1 hour' WHERE user_id=$1",[owner.id]);
    }
  });

  await t.test('FIELD-01 overall deadline cancels a held BEGIN and abandons its lease', async () => {
    const original=pg.Client.prototype.query;
    let release, reached, suspendedClient;
    const statements=[];
    const held=new Promise(resolve=>{ release=resolve; });
    const started=new Promise(resolve=>{ reached=resolve; });
    pg.Client.prototype.query=function (sql,...args) {
      const result=original.call(this,sql,...args);
      if (this.user!=='crm_app') return result;
      if (sql==='BEGIN' && !suspendedClient) {
        suspendedClient=this;
        return result.then(async value=>{ reached(); await held; return value; });
      }
      if (this===suspendedClient) statements.push(sql);
      return result;
    };
    const time=performance.now();
    const pending=createField(id,'Deadline','release_deadline');
    try {
      await Promise.race([started,pending.then(result=>assert.fail(JSON.stringify(result.value)))]);
      const result=await pending;
      assert.deepEqual([result.status,result.value],[503,{error:{code:'fields_unavailable'}}]);
      assert.ok(performance.now()-time>=14_850 && performance.now()-time<16_500);
      await until(async ()=>(await admin.query(
        'SELECT NOT EXISTS(SELECT FROM pg_stat_activity WHERE pid=$1) AS released',[suspendedClient.processID],
      )).rows[0].released,'discarded connection');
      release();
      await new Promise(resolve=>setImmediate(resolve));
      assert.deepEqual(statements,[]);
      assert.equal((await admin.query('SELECT id FROM crm.entity_custom_fields WHERE entity_id=$1 AND code=$2',[id,'release_deadline'])).rowCount,0);
    } finally {
      release();
      pg.Client.prototype.query=original;
      await pending.catch(()=>{});
    }
  });

  await t.test('session expiry during an entity row lock prevents the update', async () => {
    const blocker=await connectAdmin();
    let pending;
    try {
      await blocker.query('BEGIN');
      await blocker.query('SELECT id FROM crm.entities WHERE id=$1 FOR UPDATE',[id]);
      await admin.query("UPDATE crm.auth_sessions SET expires_at=clock_timestamp()+interval '1 second' WHERE user_id=$1",[owner.id]);
      pending=patch(id,{name:'Expired must not write'});
      await waitForLock(blocker,'%SELECT name, name_key%FOR UPDATE%');
      await until(async ()=>(await admin.query(
        'SELECT expires_at<=clock_timestamp() AS elapsed FROM crm.auth_sessions WHERE user_id=$1',[owner.id],
      )).rows[0].elapsed,'session expiry at the database');
      await blocker.query('COMMIT');
      const result=await pending;
      assert.deepEqual([result.status,result.value],[401,{error:{code:'session_required'}}]);
      assert.deepEqual((await admin.query('SELECT name FROM crm.entities WHERE id=$1',[id])).rows,[{name:'Équipe'}]);
    } finally {
      await blocker.query('ROLLBACK');
      await blocker.end();
      await pending?.catch(()=>{});
      await admin.query("UPDATE crm.auth_sessions SET expires_at=clock_timestamp()+interval '1 hour' WHERE user_id=$1",[owner.id]);
    }
  });

  await t.test('revocation while mutations wait for the session prevents both writes', async () => {
    const blocker=await connectAdmin();
    let pending, fieldPending;
    try {
      await blocker.query('BEGIN');
      await blocker.query('SELECT user_id FROM crm.auth_sessions WHERE user_id=$1 FOR UPDATE',[owner.id]);
      pending=create('Revoked fixture','revoked_fixture');
      fieldPending=createField(id,'Revoked field','revoked_field');
      const pid=(await blocker.query('SELECT pg_backend_pid() AS pid')).rows[0].pid;
      await until(async ()=>(await admin.query(
        "SELECT count(*)::int AS blocked FROM pg_stat_activity WHERE wait_event_type='Lock' AND query LIKE '%SELECT user_id FROM crm.auth_sessions%FOR SHARE%' AND datname=current_database() AND ($1=ANY(pg_blocking_pids(pid)) OR cardinality(pg_blocking_pids(pid))>0)",
        [pid],
      )).rows[0].blocked===2,'both mutations waiting for the fixture session lock');
      await blocker.query('DELETE FROM crm.auth_sessions WHERE user_id=$1',[owner.id]);
      await blocker.query('COMMIT');
      const result=await pending;
      assert.deepEqual([result.status,result.value],[401,{error:{code:'session_required'}}]);
      const field=await fieldPending;
      assert.deepEqual([field.status,field.value],[401,{error:{code:'session_required'}}]);
      assert.deepEqual((await admin.query('SELECT id FROM crm.entities WHERE code=$1',['revoked_fixture'])).rows,[]);
      assert.deepEqual((await admin.query('SELECT id FROM crm.entity_custom_fields WHERE entity_id=$1 AND code=$2',[id,'revoked_field'])).rows,[]);
    } finally {
      await blocker.query('ROLLBACK');
      await blocker.end();
      await pending?.catch(()=>{});
      await fieldPending?.catch(()=>{});
    }
  });
});
