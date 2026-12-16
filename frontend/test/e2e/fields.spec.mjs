import { expect, test } from '@playwright/test';

const uuid = n => 'c0000000-0000-4000-8000-' + String(n).padStart(12, '0');
const entity = { id: uuid(1), code: 'orders', name: 'Заказы', description: 'Настройки заказов' };
const root = '/api/v1/entities';
const collection = root+'/'+entity.id+'/fields';
const system = [
  ['id','ID','integer'], ['created_at','Дата создания','timestamptz'], ['updated_at','Дата изменения','timestamptz'],
  ['created_by','Кем создана','user_uuid'], ['updated_by','Кем изменена','user_uuid'], ['assignees','Ответственный','user_uuid_list'],
].map(([code,name,type],index)=>({id:uuid(20+index),code,name,type,isRequired:true,isSystem:true}));
const baseCustom = { id:uuid(49), code:'street', name:'Straße', type:'string', isRequired:false,
  isSystem:false, defaultValue:null, isMultiline:false };
const session = { user:{ id:uuid(90), login:'field.admin', firstName:'Анна', lastName:'Орлова', middleName:null },
  csrfToken:'A'.repeat(43), expiresAt:new Date(Date.now()+3600_000).toISOString() };

function deferred(){
  let resolve;
  const promise=new Promise(done=>{resolve=done;});
  return {promise,resolve};
}

async function fixture(page, ...custom){
  const data=new Map([...system,...custom].map(field=>[field.id,{...field}]));
  const state={data,calls:[],signedIn:true, entityExists:true, entityReads:0, listError:false, defer:null, reject:null};
  let nextId=100;
  const failure=(route,status,code)=>route.fulfill({status,json:{error:{code}}});
  await page.context().route('**/api/v1/**',async route=>{
    const {pathname}=new URL(route.request().url());
    const method=route.request().method();
    if(pathname==='/api/v1/initial-setup/status')return route.fulfill({json:{completed:true}});
    if(pathname==='/api/v1/auth/session')return state.signedIn ? route.fulfill({json:session}) : failure(route,401,'session_required');
    if(pathname==='/api/v1/users')return route.fulfill({json:{items:[], pageSize:25, nextCursor:null, timeZone:'UTC'}});
    if(pathname.endsWith('/avatar'))return failure(route,404,'avatar_not_found');
    if(pathname===root){
      state.entityReads++;
      const items=state.entityExists?[{...entity,description:undefined}]:[];
      return route.fulfill({json:{page:1,pageSize:25,total:items.length,items}});
    }
    if(pathname===root+'/'+entity.id)return route.fulfill({json:{...entity,systemFields:[...data.values()]
      .filter(field=>field.isSystem).map(({id,code:key,name,type})=>({id,key,name,type}))}});
    if(pathname!==collection&&!pathname.startsWith(collection+'/'))return route.abort();
    const body=route.request().postDataJSON();
    state.calls.push({method,pathname,body});
    if(state.defer?.method===method&&state.defer.pathname===pathname){
      const {entered,release}=state.defer;
      state.defer=null;
      entered.resolve();
      await release.promise;
    }
    const id=pathname.slice(collection.length+1), current=data.get(id);
    if(method==='GET'){
      if(!state.entityExists)return failure(route,404,'entity_not_found');
      if(state.listError&&!id)return failure(route,503,'fields_unavailable');
      if(id)return current ? route.fulfill({json:current}) : failure(route,404,'field_not_found');
      const all=[...data.values()];
      const summarize=({id,name,code,type,isRequired})=>({id,name,code,type,isRequired});
      return route.fulfill({json:{systemFields:all.filter(item=>item.isSystem).map(summarize),
        customFields:all.filter(item=>!item.isSystem).map(summarize)}});
    }
    expect(route.request().headers()['x-crm-csrf']).toBe(session.csrfToken);
    const reject=state.reject;
    state.reject=null;
    if(reject&&!reject.commit)return failure(route,reject.status,reject.code);
    if(method==='POST'){
      const field={id:uuid(nextId++),isSystem:false,...body};
      data.set(field.id,field);
      if(reject)return failure(route,reject.status,reject.code);
      return route.fulfill({status:201,headers:{Location:collection+'/'+field.id},json:field});
    }
    if(!current)return failure(route,404,'field_not_found');
    if(method==='PATCH')data.set(id,{...current,...body,name:(body.name??current.name).normalize('NFC')});
    else data.delete(id);
    if(reject)return failure(route,reject.status,reject.code);
    return method==='DELETE' ? route.fulfill({status:204}) : route.fulfill({json:data.get(id)});
  });
  return state;
}

const button=(scope,name)=>scope.getByRole('button',{name,exact:true});
const tab=(page,name)=>page.getByRole('tab',{name,exact:true});
const label=(scope,name)=>scope.getByLabel(name,{exact:true});
const dialog=(page,name)=>page.getByRole('dialog',{name,exact:true});
const writes=state=>state.calls.filter(call=>call.method!=='GET');
const loads=state=>state.calls.filter(call=>call.method==='GET'&&call.pathname===collection).length;
async function openEntity(page){
  await page.goto('/');
  await page.getByRole('link',{name:'Конструктор сущностей',exact:true}).click();
  await button(page,entity.name).click();
  await expect(dialog(page,entity.name)).toBeVisible();
}
async function openFields(page){
  await openEntity(page);
  await tab(page,'Поля').click();
  await expect(page.getByRole('table',{name:'Системные поля',exact:true})).toBeVisible();
}

test.use({viewport:{width:1280,height:800}});

test('settings tab, rejected discard, lazy list, keyboard and persistent Unicode search',async ({page})=>{
  const state=await fixture(page,baseCustom);
  await openEntity(page);
  await expect(tab(page,'Настройки')).toHaveAttribute('aria-selected','true');
  await expect(page.getByRole('heading',{name:'Системные поля'})).toHaveCount(0);
  expect(loads(state)).toBe(0);
  await button(page,'Редактировать').click();
  await label(page,'Название').fill('Изменённые заказы');
  await tab(page,'Поля').click();
  await button(page,'Продолжить редактирование').click();
  await expect(label(page,'Название')).toHaveValue('Изменённые заказы');
  await tab(page,'Поля').click();
  await button(page,'Отменить изменения').click();
  const search=label(page,'Поиск полей');
  await expect(search).toBeVisible();
  await expect(button(page,'Straße')).toBeVisible();
  await search.fill('\u00a0 STRASSE \u2002');
  await expect(page.getByRole('table',{name:'Системные поля',exact:true}).getByRole('row')).toHaveCount(1);
  await expect(button(page,'Straße')).toBeVisible();
  expect(loads(state)).toBe(1);
  await tab(page,'Поля').focus();
  await page.keyboard.press('ArrowLeft');
  await expect(tab(page,'Настройки')).toBeFocused();
  await page.keyboard.press('Enter');
  await expect(page.getByText(entity.description)).toBeVisible();
  state.listError=true;
  await tab(page,'Поля').click();
  await expect(page.getByText('Не удалось загрузить список полей.')).toBeVisible();
  await expect(search).toHaveValue('\u00a0 STRASSE \u2002');
  state.listError=false;
  await button(page,'Повторить').click();
  await expect(button(page,'Straße')).toBeVisible();
  expect(loads(state)).toBe(3);
  await page.setViewportSize({width:840,height:640});
  await expect(page.getByRole('table',{name:'Пользовательские поля',exact:true})).toBeVisible();
  const box=await dialog(page,entity.name).boundingBox();
  expect(box.x).toBeGreaterThanOrEqual(0);
  expect(box.x+box.width).toBeLessThanOrEqual(840);
  await dialog(page,entity.name).locator('.users-dialog-heading').getByRole('button',{name:'Закрыть'}).click();
  await button(page,entity.name).click();
  await tab(page,'Поля').click();
  await expect(search).toHaveValue('');
});

test('creates a string, preserves multiline input, refreshes on close and deletes explicitly',async ({page})=>{
  const state=await fixture(page);
  await openFields(page);
  await expect(page.getByText('Пользовательские поля ещё не созданы')).toBeVisible();
  await button(page,'Создать поле').click();
  const form=dialog(page,'Создать поле');
  const name=label(form,'Название');
  await expect(name).toBeFocused();
  await expect(button(form,'Сохранить')).toBeDisabled();
  await name.fill('Ёлки — 24');
  await expect(label(form,'Системный код')).toHaveValue('yolki_24');
  await expect(label(form,'Тип поля')).toHaveValue('string');
  const value=label(form,'Значение по умолчанию');
  await value.evaluate(element=>{
    const paste=new Event('paste',{bubbles:true,cancelable:true});
    Object.defineProperty(paste,'clipboardData',{value:{getData:()=> 'Пункт A\r\nПункт B'}});
    element.dispatchEvent(paste);
  });
  await expect(value).toHaveValue('Пункт A\nПункт B');
  await expect(value).toBeFocused();
  await expect(button(form,'Сохранить')).toBeDisabled();
  await label(form,'Многострочный режим').check();
  await label(form,'Многострочный режим').uncheck();
  await expect(value).toHaveValue('Пункт A\nПункт B');
  await expect(form.locator('textarea').first()).toBeVisible();
  await expect(button(form,'Сохранить')).toBeDisabled();
  expect(writes(state)).toEqual([]);
  await label(form,'Многострочный режим').check();
  await label(form,'Обязательное поле').check();
  await button(form,'Сохранить').click();
  const card=dialog(page,'Ёлки — 24');
  await expect(card).toBeVisible();
  expect(writes(state)[0].body).toEqual({name:'Ёлки — 24',code:'yolki_24',type:'string',isRequired:true,
    defaultValue:'Пункт A\nПункт B',isMultiline:true});
  expect(loads(state)).toBe(1);
  await button(card,'Закрыть').click();
  await expect(button(page,'Ёлки — 24')).toBeVisible();
  expect(loads(state)).toBe(2);
  await label(page,'Поиск полей').fill('yolki');
  await expect(page.getByRole('table',{name:'Системные поля',exact:true}).getByRole('row')).toHaveCount(1);
  await button(page,'Ёлки — 24').click();
  await button(card,'Удалить').click();
  await expect(page.getByText(/включая записи в корзине/)).toBeVisible();
  state.reject={status:503,code:'fields_unavailable'};
  await button(page,'Удалить поле').click();
  await expect(card).toBeVisible();
  await button(card,'Удалить').click();
  await button(page,'Удалить поле').click();
  await expect(page.getByText('Поле удалено',{exact:true})).toBeVisible();
  await expect(label(page,'Поиск полей')).toHaveValue('yolki');
  await expect(label(page,'Поиск полей')).toBeFocused();
});

test('renames system fields and reconciles an uncertain partial PATCH without replay',async ({page})=>{
  const state=await fixture(page,{...baseCustom,name:'A\u0327\u1acf'});
  await openFields(page);
  await button(page,'ID').click();
  const systemCard=dialog(page,'ID');
  await expect(button(systemCard,'Удалить')).toHaveCount(0);
  await button(systemCard,'Редактировать').click();
  await expect(label(page,'Системный код')).toHaveCount(0);
  await expect(label(page,'Обязательное поле')).toHaveCount(0);
  await label(page,'Название').fill('Ключ');
  await button(page,'Сохранить').click();
  await expect(dialog(page,'Ключ')).toBeVisible();
  expect(writes(state)[0].body).toEqual({name:'Ключ'});
  await button(dialog(page,'Ключ'),'Закрыть').click();
  await button(page,'A\u0327\u1acf').click();
  await button(page,'Редактировать').click();
  await label(page,'Название').fill(' A\u1acf\u0327 ');
  await expect(button(page,'Сохранить')).toBeDisabled();
  await label(page,'Значение по умолчанию').fill(' Черновик ');
  state.reject={status:503,code:'field_outcome_unknown'};
  await button(page,'Сохранить').click();
  await expect(page.getByText('Не удалось подтвердить результат.',{exact:true})).toBeVisible();
  state.data.set(baseCustom.id,{...state.data.get(baseCustom.id),isRequired:true});
  await button(page,'Проверить состояние').click();
  await expect(page.getByText('Текущее сохранённое состояние')).toBeVisible();
  await expect(label(page,'Значение по умолчанию')).toHaveValue(' Черновик ');
  await expect(label(page,'Обязательное поле')).toBeChecked();
  expect(writes(state).map(call=>call.body)).toEqual([{name:'Ключ'},{defaultValue:'Черновик'}]);
  await page.keyboard.press('Escape');
  await button(page,'Продолжить редактирование').click();
  await expect(label(page,'Значение по умолчанию')).toHaveValue(' Черновик ');
  await button(page,'Отмена').click();
  await expect(page.getByRole('heading',{name:'A\u0327\u1acf',exact:true})).toBeVisible();
});

test('drops late field responses and clears the card and search on session loss',async ({page})=>{
  const state=await fixture(page,baseCustom);
  await openFields(page);
  const delayed={method:'GET',pathname:collection+'/'+baseCustom.id,entered:deferred(),release:deferred()};
  state.defer=delayed;
  await button(page,'Straße').click();
  await delayed.entered.promise;
  await page.keyboard.press('Escape');
  delayed.release.resolve();
  await expect(button(page,'Straße')).toBeFocused();
  await expect(dialog(page,'Карточка поля')).toHaveCount(0);

  const pending={method:'GET',pathname:collection+'/'+baseCustom.id,entered:deferred(),release:deferred()};
  state.defer=pending;
  await label(page,'Поиск полей').fill('strasse');
  await expect(page.getByRole('table',{name:'Системные поля',exact:true}).getByRole('row')).toHaveCount(1);
  await button(page,'Straße').click();
  await expect(dialog(page,'Карточка поля')).toBeVisible();
  await pending.entered.promise;
  state.signedIn=false;
  pending.release.resolve();
  await expect(page.getByLabel('Пароль',{exact:true})).toBeVisible();
  await expect(page.getByRole('dialog')).toHaveCount(0);
  await expect(page.getByText('Straße',{exact:true})).toHaveCount(0);
});

test('uncertain create and delete reconcile by exact code or UUID and never replay writes',async ({page})=>{
  const state=await fixture(page,baseCustom);
  await openFields(page);
  await button(page,'Создать поле').click();
  const form=dialog(page,'Создать поле');
  await label(form,'Название').fill('Новая строка');
  await label(form,'Системный код').fill('new_field');
  await label(form,'Значение по умолчанию').fill('Исходное значение');
  state.reject={status:503,code:'field_outcome_unknown',commit:true};
  await button(form,'Сохранить').click();
  await expect(button(form,'Проверить состояние')).toBeVisible();
  state.listError=true;
  await button(form,'Проверить состояние').click();
  await expect(form.getByText(/Не удалось проверить состояние поля/)).toBeVisible();
  await expect(label(form,'Значение по умолчанию')).toHaveValue('Исходное значение');
  state.listError=false;
  await button(form,'Проверить состояние').click();
  await expect(form.getByText('Текущее сохранённое состояние')).toBeVisible();
  await expect(label(form,'Значение по умолчанию')).toHaveValue('Исходное значение');
  await button(form,'Открыть найденное поле').click();
  const card=dialog(page,'Новая строка');
  await expect(card).toBeVisible();
  expect(writes(state).map(call=>call.method)).toEqual(['POST']);
  await button(card,'Удалить').click();
  state.reject={status:503,code:'field_outcome_unknown',commit:true};
  await button(page,'Удалить поле').click();
  await button(page,'Проверить состояние').click();
  await expect(page.getByText('Поле с этим идентификатором сейчас не найдено.')).toBeVisible();
  expect(writes(state).map(call=>call.method)).toEqual(['POST','DELETE']);
});

test('uncertain field DELETE closes both dialogs when reconciliation confirms the parent is missing', async ({page}) => {
  const state=await fixture(page,baseCustom);
  const path=collection+'/'+baseCustom.id;
  await openFields(page);
  await button(page,baseCustom.name).click();
  await button(dialog(page,baseCustom.name),'Удалить').click();
  state.reject={status:503,code:'field_outcome_unknown',commit:true};
  await button(page,'Удалить поле').click();
  await expect(button(page,'Проверить состояние')).toBeVisible();
  const previousCalls=state.calls.length;
  const previousEntityReads=state.entityReads;
  state.entityExists=false;

  await button(page,'Проверить состояние').click();

  await expect(page.getByText('Сущность и поле с этими идентификаторами сейчас не найдены.',{exact:true})).toBeVisible();
  await expect(page.locator('dialog[open]')).toHaveCount(0);
  await expect(page.getByText('Сущностей пока нет',{exact:true})).toBeVisible();
  await expect(button(page,entity.name)).toHaveCount(0);
  expect(state.entityReads).toBe(previousEntityReads+1);
  expect(state.calls.slice(previousCalls)).toEqual([{method:'GET',pathname:path,body:null}]);
  expect(writes(state)).toEqual([{method:'DELETE',pathname:path,body:null}]);
});
