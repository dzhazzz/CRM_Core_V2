import assert from 'node:assert/strict';
import { after, test } from 'node:test';
import { createServer } from 'vite';

const vite = await createServer({ configFile:false, server:{middlewareMode:true,ws:false}, appType:'custom' });
after(()=>vite.close());
const load = name => vite.ssrLoadModule('/frontend/src/features/entities/'+name+'.ts');
const { foldFieldSearch, filterFields, changedFieldSettings, emptyFieldDraft, normalizeFieldDefault,
  validateFieldDraft, systemCodes } = await load('fields-model');
const { getFields, getField, createField, updateField, deleteField } = await load('fields-api');
const signal = new AbortController().signal;
const uuid = n => 'a0000000-0000-4000-8000-'+String(n).padStart(12,'0');
const entity = uuid(1), id = uuid(2), base = '/api/v1/entities/'+entity+'/fields';
const field = {id, name:'Straße', code:'road', type:'string', isRequired:false,
  isMultiline:false, isSystem:false, defaultValue:null};
const draft = { ...emptyFieldDraft, name:'Straße', code:'road' };

test('Unicode 17 C/F and NFD handle canonical equivalents without native Unicode normalization', t => {
  t.mock.method(String.prototype,'normalize',()=>{throw Error('Native normalization used');});
  for(const [a,b] of [['Straße','STRASSE'],['ς','Σ'],['ﬃ','FFI'],['É','E\u0301'],['\u1c89','\u1c8a'],
    ['A\u0327\u1acf','a\u1acf\u0327'],['\u1f80','\u03b1\u0313\u03b9']]){
    assert.equal(foldFieldSearch(a),foldFieldSearch(b));
  }
  assert.notEqual(foldFieldSearch('İ'),foldFieldSearch('I'));
  const second={...field,id:uuid(3),code:'main_road',name:'E\u0301quipe'};
  const all={systemFields:[],customFields:[field,second]};
  assert.deepEqual(filterFields(all,'\u0085 STRASSE \u2005').customFields,[field]);
  assert.deepEqual(filterFields(all,' ÉQU ').customFields,[second]);
  assert.deepEqual(filterFields(all,'ROAd').customFields,[field,second]);
  assert.equal(filterFields(all,'\u0085\u3000'),all);
});

test('field validation supports both modes, reserved codes and exact partial PATCH', () => {
  for(const sequence of ['\n','\r','\r\n','\u2028','\u2029']){
    assert.deepEqual(normalizeFieldDefault(sequence,false),{error:'line_break'});
    assert.deepEqual(normalizeFieldDefault(' \tA'+sequence+'B\u00a0',true),{value:'A\nB'});
  }
  for(const scalar of ['\u0000','\u001b','\u0085','\ud800']){
    assert.deepEqual(normalizeFieldDefault(scalar,true),{error:'invalid_characters'});
  }
  assert.deepEqual(normalizeFieldDefault('\t \u00a0',false),{value:null});
  assert.deepEqual(normalizeFieldDefault(' A\tB ',false),{value:'A\tB'});
  assert.deepEqual(normalizeFieldDefault('😀'.repeat(10_000),true),{value:'😀'.repeat(10_000)});
  assert.deepEqual(normalizeFieldDefault('😀'.repeat(10_001),true),{error:'too_long'});
  for(const code of systemCodes)assert.equal(validateFieldDraft({...draft,code},true,false).code,'reserved');
  assert.deepEqual(changedFieldSettings({...draft,defaultValue:'\u00a0'},field),{});
  assert.deepEqual(changedFieldSettings({...draft,name:'STRASSE',defaultValue:'a\r\nb',isMultiline:true},field),
    {name:'STRASSE',defaultValue:'a\nb',isMultiline:true});
  const multiline={...field,defaultValue:'a\nb',isMultiline:true};
  assert.deepEqual(changedFieldSettings(draft,multiline),{defaultValue:null,isMultiline:false});
});

test('field transport binds the parent and field IDs, validates response identity and does not retry', async t => {
  const observed=[];
  let mock;
  t.mock.method(globalThis,'fetch',async (path,options)=>{
    observed.push([path,options.method,options.headers,options.body]);
    return mock;
  });
  mock=Response.json(field);
  assert.deepEqual(await getField(entity,id,signal),{ok:true,value:field});
  mock=Response.json({...field,id:uuid(9)});
  assert.deepEqual(await getField(entity,id,signal),{ok:false,code:'unverified_response'});
  const body={name:'Straße',code:'road',type:'string',isRequired:false,isMultiline:false,defaultValue:null};
  mock=Response.json(field,{status:201,headers:{Location:base+'/'+id}});
  assert.equal((await createField(entity,body,'csrf',signal)).ok,true);
  mock=Response.json(field,{status:201,headers:{Location:'/api/v1/entities/'+uuid(7)+'/fields/'+id}});
  assert.equal((await createField(entity,body,'csrf',signal)).code,'field_outcome_unknown');
  mock=Response.json({error:{code:'field_name_conflict'}},{status:409});
  assert.equal((await updateField(entity,id,{name:'Other'},'csrf',signal)).code,'field_name_conflict');
  mock=new Response(null,{status:204});
  assert.equal((await deleteField(entity,id,'csrf',signal)).ok,true);
  mock=Response.json({systemFields:[],customFields:[field]});
  assert.equal((await getFields(entity,signal)).code,'unverified_response');
  assert.deepEqual(observed.map(([path,method])=>[path,method]),[
    [base+'/'+id,'GET'],[base+'/'+id,'GET'],[base,'POST'],[base,'POST'],[base+'/'+id,'PATCH'],[base+'/'+id,'DELETE'],[base,'GET'],
  ]);
  assert.deepEqual(observed[4].slice(2),[{'X-CRM-CSRF':'csrf','Content-Type':'application/json'},'{"name":"Other"}']);
  assert.deepEqual(observed[5].slice(2),[{'X-CRM-CSRF':'csrf'},undefined]);
});
