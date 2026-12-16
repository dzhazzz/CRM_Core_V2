import assert from 'node:assert/strict';
import test from 'node:test';
import { validateFieldCreate, validateFieldPatch, resolveFieldPatch } from '../../dist/backend/entities/fields-validation.js';
import { insertField, updateField } from '../../dist/backend/entities/fields.sql.js';

const create = input => validateFieldCreate({ name:'Field', code:'field', type:'string', ...input });
function invalid(fn, field, code) {
  assert.throws(fn, error => {
    assert.equal(error.code,'validation_failed');
    assert.ok(error.getResponse().error.fields.some(item => item.field===field && item.code===code));
    return true;
  });
}

test('field names reuse Unicode 17.0, case folding and entity code validation', () => {
  assert.deepEqual(create({name:' Équipe\u00a0  Nord '}).name,{name:'Équipe Nord',nameKey:'équipe nord'});
  assert.deepEqual(create({name:'E\u0301quipe'}).name,create({name:'Équipe'}).name);
  assert.equal(create({name:'Straße'}).name.nameKey,create({name:'STRASSE'}).name.nameKey);
  for (const code of ['id','created_at','updated_at','created_by','updated_by','assignees','a_','a\n','A']) {
    invalid(()=>create({code}),'code','invalid_format');
  }
  invalid(()=>create({name:'\ud800'}),'name','invalid_characters');
  invalid(()=>create({name:'Я'.repeat(129)}),'name','too_long');
  invalid(()=>create({code:'a'.repeat(65)}),'code','too_long');
  invalid(()=>create({type:'integer'}),'type','invalid_format');
  assert.equal(create({code:'a'.repeat(64)}).code.length,64);
});

test('string defaults validate scalars, separators, White_Space and length in both modes', () => {
  assert.deepEqual(create(),{
    name:{name:'Field',nameKey:'field'},code:'field',isRequired:false,defaultValue:null,isMultiline:false,
  });
  for (const value of [null,'',' \t\u00a0\u2007 ']) assert.equal(create({defaultValue:value}).defaultValue,null);
  assert.equal(create({defaultValue:'\u00a0a\t\u2007b\u3000'}).defaultValue,'a\t\u2007b');
  assert.equal(create({defaultValue:'\ufeffA\ufeff'}).defaultValue,'\ufeffA\ufeff');
  for (const separator of ['\n','\r','\r\n','\u2028','\u2029']) {
    invalid(()=>create({defaultValue:separator}),'defaultValue','invalid_characters');
    assert.equal(create({isMultiline:true,defaultValue:' A'+separator+'B '}).defaultValue,'A\nB');
  }
  for (const forbidden of ['\u0000','\u007f','\u0085','\udfff']) {
    invalid(()=>create({defaultValue:forbidden,isMultiline:true}),'defaultValue','invalid_characters');
  }
  assert.equal(create({defaultValue:' '+ '😀'.repeat(10_000)+' '}).defaultValue,'😀'.repeat(10_000));
  invalid(()=>create({defaultValue:'😀'.repeat(10_001)}),'defaultValue','too_long');
  invalid(()=>create({defaultValue:1}),'defaultValue','invalid_type');
  invalid(()=>create({isMultiline:1}),'isMultiline','invalid_type');
  invalid(()=>create({isRequired:null}),'isRequired','invalid_type');
});

test('PATCH validates the merged state and confines system fields to names', () => {
  const current={name:'Équipe',nameKey:'équipe',settings:{defaultValue:'A\nB',isMultiline:true,isRequired:true}};
  invalid(()=>resolveFieldPatch({isMultiline:false},current),'defaultValue','invalid_characters');
  assert.deepEqual(resolveFieldPatch({isMultiline:false,defaultValue:null},current),
    {...current,settings:{defaultValue:null,isMultiline:false,isRequired:true}});
  assert.deepEqual(resolveFieldPatch({name:' E\u0301quipe '},current),current);
  invalid(()=>validateFieldPatch({code:'other'}),'code','immutable');
  invalid(()=>resolveFieldPatch({defaultValue:null},{name:'ID',nameKey:'id'}),'defaultValue','immutable');
  assert.throws(()=>validateFieldPatch({}),{code:'invalid_request'});
  assert.throws(()=>validateFieldPatch({created_at:'...'}),{code:'invalid_request'});
});

test('a normalized no-op issues no UPDATE; insertion regenerates a colliding UUID within the parent', async () => {
  const current={id:'f',code:'id',name:'ID',nameKey:'id'};
  const noop=await updateField({query:()=>assert.fail('Unexpected SQL for no-op')},'e',current,resolveFieldPatch({name:' ID '},current));
  assert.equal(noop,false);
  const attempts=[];
  const field=await insertField({query:async (sql,values)=>{
    assert.equal(values[0]==='parent'||values[1]==='parent',true);
    if (sql.includes('INSERT INTO')) {
      assert.equal(values[0],attempts[2]);
      return {rowCount:1};
    }
    if (sql.includes('AND id = $2::uuid')) {
      assert.match(sql,/crm\.entity_system_fields[\s\S]+crm\.entity_custom_fields/);
      attempts.push(values[1]);
      return {rows:[{occupied:attempts.length<3}]};
    }
    return {rows:[{occupied:false}]};
  }},'parent',create());
  assert.equal(field.id,attempts[2]);
  assert.equal(new Set(attempts).size,3);
  assert.ok(attempts.every(id=>/^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/.test(id)));
});
