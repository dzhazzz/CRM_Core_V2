import { expect, test } from '@playwright/test';
import { join } from 'node:path';

const prefix = '/api/v1/entities';
const admin = { id: 'a0000000-0000-4000-8000-000000000001', login: 'test.admin',
  firstName: 'Елена', lastName: 'Морозова', middleName: null };
const member = { ...admin, id: 'a0000000-0000-4000-8000-000000000002', login: 'test.member' };
const expiresAt = new Date(Date.now() + 60 * 60_000).toISOString();
const auth = user => ({ user, csrfToken: (user === admin ? 'A' : 'E').repeat(43), expiresAt });
const uuid = n => 'b0000000-0000-4000-8000-' + String(n).padStart(12, '0');
const fields = [
  ['id', 'ID', 'integer'], ['created_at', 'Дата создания', 'timestamptz'],
  ['updated_at', 'Дата изменения', 'timestamptz'], ['created_by', 'Кем создана', 'user_uuid'],
  ['updated_by', 'Кем изменена', 'user_uuid'], ['assignees', 'Ответственный', 'user_uuid_list'],
].map(([key, name, type], index) => ({ id: uuid(101 + index), key, name, type }));
const fixtureEntity = (n, name, code, description = null) =>
  ({ id: uuid(n), name, code, description, systemFields: fields });

async function fixture(context, rows = []) {
  const data = new Map(rows.map(row => [row.id, row]));
  const calls = [];
  const state = { user: admin, unavailable: false, listFailure: undefined, failure: undefined, delay: undefined, calls, data };
  let nextId = 50;
  const error = (route, status, code) => route.fulfill({ status, json: { error: { code } } });
  await context.route('**/api/v1/**', async route => {
    const { pathname, searchParams } = new URL(route.request().url());
    const method = route.request().method();
    if (pathname === '/api/v1/initial-setup/status') return route.fulfill({ json: { completed: true } });
    if (pathname === '/api/v1/auth/session') {
      return state.user ? route.fulfill({ json: auth(state.user) }) : error(route, 401, 'session_required');
    }
    if (pathname === '/api/v1/auth/logout') {
      state.user = undefined;
      return route.fulfill({ status: 204 });
    }
    if (pathname === '/api/v1/auth/login') {
      state.user = member;
      return route.fulfill({ json: auth(state.user) });
    }
    if (pathname === '/api/v1/users') {
      if (state.user !== admin) return error(route, 403, 'permission_denied');
      return route.fulfill({ json: { items: [], pageSize: 25, nextCursor: null, timeZone: 'UTC' } });
    }
    if (pathname.endsWith('/avatar')) return error(route, 404, 'avatar_not_found');
    if (!pathname.startsWith(prefix)) return route.abort();

    const call = { method, pathname, query: Object.fromEntries(searchParams), body: route.request().postDataJSON() };
    calls.push(call);
    if (!state.user) return error(route, 401, 'session_required');
    if (state.user !== admin) return error(route, 403, 'permission_denied');
    if (state.unavailable) return error(route, 503, 'permission_unavailable');
    const id = pathname.slice(prefix.length + 1);
    const current = data.get(id);
    if (method === 'GET') {
      if (id) {
        if (state.delay) {
          state.delay.entered.resolve();
          await state.delay.release.promise;
        }
        try {
          return current ? await route.fulfill({ json: current }) : await error(route, 404, 'entity_not_found');
        } catch { return; }
      }
      if (state.listFailure) return error(route, 503, state.listFailure);
      const code = searchParams.get('code');
      const items = [...data.values()].filter(row => !code || row.code === code)
        .sort((a, b) => a.name < b.name ? -1 : a.name === b.name ? 0 : 1);
      const pageSize = Number(searchParams.get('pageSize'));
      const page = Math.min(Number(searchParams.get('page')), Math.max(1, Math.ceil(items.length / pageSize)));
      return route.fulfill({ json: { page, pageSize, total: items.length,
        items: items.slice((page - 1) * pageSize, page * pageSize).map(({ id, name, code }) => ({ id, name, code })) } });
    }
    expect(route.request().headers()['x-crm-csrf']).toBe(auth(admin).csrfToken);
    const failure = state.failure;
    state.failure = undefined;
    if (failure === 'dependency') return error(route, 409, 'entity_has_dependencies');
    if (failure === 'unknown-negative') return error(route, 503, 'entity_outcome_unknown');
    let value;
    if (method === 'POST') {
      const { name, code, description } = call.body;
      const canonical = name.trim().replace(/\s+/g, ' ').normalize('NFC');
      if ([...data.values()].some(row => row.code === code)) return error(route, 409, 'entity_code_conflict');
      if ([...data.values()].some(row => row.name === canonical)) return error(route, 409, 'entity_name_conflict');
      value = fixtureEntity(nextId++, canonical, code, description);
      data.set(value.id, value);
    } else {
      if (!current) return error(route, 404, 'entity_not_found');
      if (method === 'PATCH') {
        value = { ...current, ...call.body };
        data.set(id, value);
      } else {
        data.delete(id);
      }
    }
    if (failure === 'disconnect') return route.abort('failed');
    if (failure === 'unknown-committed') return error(route, 503, 'entity_outcome_unknown');
    if (method === 'POST') return route.fulfill({ status: 201, json: value, headers: { Location: prefix + '/' + value.id } });
    if (method === 'DELETE') return route.fulfill({ status: 204 });
    return route.fulfill({ json: value });
  });
  return state;
}

const screen = page => page.getByRole('heading', { name: 'Конструктор сущностей', exact: true });
const nav = page => page.getByRole('link', { name: 'Конструктор сущностей', exact: true });
const dialog = page => page.getByRole('dialog');
const action = (page, name) => page.getByRole('button', { name, exact: true });
const field = (page, name) => page.getByLabel(name, { exact: true });
const writes = state => state.calls.filter(call => call.method !== 'GET');

async function createForm(page, name) {
  await action(page, 'Создать сущность').click();
  await field(page, 'Название').fill(name);
}

test('Unicode 17 canonical no-op sends no PATCH, while a change of case is saved', async ({ context, page }) => {
  const canonical = 'A\u0327\u1acf';
  const changedCase = 'a\u0327\u1acf';
  const entity = fixtureEntity(1, canonical, 'unicode_case');
  const state = await fixture(context, [entity]);
  await page.setViewportSize({ width: 1280, height: 800 });
  await page.goto('/#entities');
  await action(page, canonical).click();
  await action(dialog(page), 'Редактировать').click();
  const name = field(dialog(page), 'Название');
  const save = action(dialog(page), 'Сохранить');

  await name.fill('A\u1acf\u0327');
  await expect(save).toBeDisabled();
  await name.press('Enter');
  await name.evaluate(input => input.form.requestSubmit());
  expect(writes(state)).toHaveLength(0);

  await name.fill(changedCase);
  await expect(save).toBeEnabled();
  await save.click();
  await expect(dialog(page)).toHaveAccessibleName(changedCase);
  await expect(action(page, changedCase)).toBeAttached();
  expect(writes(state)).toEqual([{
    method: 'PATCH', pathname: prefix + '/' + entity.id, query: {}, body: { name: changedCase },
  }]);
});

test('entity list, pagination and CRUD support keyboard navigation and desktop resizing', async ({ context, page }, info) => {
  const data = Array.from({ length: 28 }, (_, index) =>
    fixtureEntity(index + 1, 'Запись ' + String(index + 1).padStart(2, '0'), 'row_' + (index + 1)));
  const state = await fixture(context, data);
  await page.setViewportSize({ width: 1280, height: 800 });
  await page.goto('/');
  await expect(nav(page)).toBeVisible();
  expect(state.calls).toHaveLength(1);
  await nav(page).focus();
  await page.keyboard.press('Enter');
  await expect(page).toHaveURL(/#entities$/);
  await expect(screen(page)).toBeFocused();
  await expect(page.getByRole('table', { name: 'Сущности' })).toBeVisible();
  await expect(page.getByText('1–25 из 28')).toBeVisible();
  expect(state.calls).toHaveLength(1);
  expect(await page.getByRole('row').nth(1).evaluate(row => row.getBoundingClientRect().height)).toBe(32);
  await field(page, 'Строк на странице').selectOption('10');
  await expect(page.getByText('1–10 из 28')).toBeVisible();
  await action(page, 'Следующая страница').click();
  await expect(page.getByText('11–20 из 28')).toBeVisible();
  await action(page, 'Следующая страница').click();
  await expect(page.getByText('21–28 из 28')).toBeVisible();
  await expect(action(page, 'Следующая страница')).toBeDisabled();
  await action(page, 'Предыдущая страница').click();
  await expect(page.getByText('11–20 из 28')).toBeVisible();

  await action(page, 'Создать сущность').focus();
  await page.keyboard.press('Enter');
  await expect(field(page, 'Название')).toBeFocused();
  const focus = await field(page, 'Название').evaluate(input => [getComputedStyle(input).outlineWidth,
    getComputedStyle(input).outlineOffset]);
  expect(focus).toEqual(['3px', '3px']);
  await page.keyboard.press('Tab');
  await expect(field(page, 'Системный код')).toBeFocused();
  await page.keyboard.press('Tab');
  await expect(field(page, 'Описание')).toBeFocused();
  expect((await dialog(page).boundingBox()).width).toBe(600);
  expect((await field(page, 'Название').boundingBox()).height).toBe(40);
  if (process.env.CRM_ENTITY_SCREENSHOTS && info.project.name === 'chromium') {
    await page.screenshot({ path: join(process.env.CRM_ENTITY_SCREENSHOTS, 'entity-create-1280x800.png') });
  }
  await action(page, 'Создать').click();
  await expect(field(page, 'Название')).toHaveAttribute('aria-invalid', 'true');
  await expect(field(page, 'Название')).toBeFocused();
  await field(page, 'Название').fill('Ёлки — 24');
  await expect(field(page, 'Системный код')).toHaveValue('yolki_24');
  await field(page, 'Системный код').fill('edited_manually');
  await field(page, 'Название').fill('Запись 13а');
  await expect(field(page, 'Системный код')).toHaveValue('zapis_13a');
  await field(page, 'Системный код').fill('row_1');
  await action(page, 'Создать').click();
  await expect(field(page, 'Системный код')).toHaveAccessibleDescription(/таким системным кодом уже существует/);
  await expect(field(page, 'Название')).toHaveValue('Запись 13а');
  await field(page, 'Системный код').fill('new_entity');
  await field(page, 'Описание').fill('Текст\nВторая строка');
  await action(page, 'Создать').click();
  await expect(dialog(page)).toHaveAccessibleName('Запись 13а');
  await expect(dialog(page).getByRole('tab', { name: 'Настройки' })).toHaveAttribute('aria-selected', 'true');
  await expect(dialog(page).getByRole('tab', { name: 'Поля' })).toBeVisible();
  await expect(dialog(page).getByRole('heading', { name: 'Системные поля' })).toHaveCount(0);
  await expect(page.getByText('11–20 из 29')).toBeAttached();
  await action(page, 'Закрыть').click();
  await expect(action(page, 'Создать сущность')).toBeFocused();
  await expect(page.getByText('11–20 из 29')).toBeVisible();
  await action(page, 'Запись 13а').focus();
  await page.keyboard.press('Enter');
  await expect(dialog(page)).toHaveAccessibleName('Запись 13а');
  await action(page, 'Редактировать').click();
  await expect(field(page, 'Системный код')).toHaveCount(0);
  await expect(action(page, 'Сохранить')).toBeDisabled();
  await field(page, 'Название').fill('  Запись  13а   ');
  await expect(action(page, 'Сохранить')).toBeDisabled();
  await field(page, 'Описание').fill('Черновик');
  await page.keyboard.press('Escape');
  await expect(dialog(page)).toHaveAccessibleName('Отменить изменения?');
  await action(page, 'Продолжить редактирование').click();
  await expect(field(page, 'Описание')).toHaveValue('Черновик');

  const editor = dialog(page);
  const description = field(editor, 'Описание');
  const narrowerWindow = { width: 960, height: 620 };
  await description.focus();
  await page.setViewportSize(narrowerWindow);
  await expect(editor).toBeInViewport({ ratio: 1 });
  expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(narrowerWindow.width);
  await expect(description).toBeFocused();
  await expect(description).toHaveValue('Черновик');
  if (process.env.CRM_ENTITY_SCREENSHOTS && info.project.name === 'chromium') {
    await page.screenshot({ path: join(process.env.CRM_ENTITY_SCREENSHOTS, 'entity-edit-960x620.png') });
  }
  await description.fill('');
  await page.keyboard.press('Tab');
  await expect(action(editor, 'Отмена')).toBeFocused();
  await page.keyboard.press('Tab');
  await expect(action(editor, 'Сохранить')).toBeFocused();
  await page.keyboard.press('Enter');
  await expect(dialog(page)).toHaveAccessibleName('Запись 13а');
  expect(writes(state).find(item => item.method === 'PATCH').body).toEqual({ description: null });

  await action(page, 'Удалить').click();
  await expect(action(page, 'Отмена')).toBeFocused();
  await action(page, 'Отмена').click();
  await expect(dialog(page)).toHaveAccessibleName('Запись 13а');
  state.failure = 'dependency';
  await action(page, 'Удалить').click();
  await action(page, 'Удалить сущность').click();
  await expect(dialog(page)).toHaveAccessibleName('Запись 13а');
  await expect(page.getByRole('alert')).toContainText('есть зависимости');
  await action(page, 'Удалить').click();
  await action(page, 'Удалить сущность').click();
  await expect(dialog(page)).toHaveCount(0);
  await expect(screen(page)).toBeFocused();
  await expect(page.getByText('11–20 из 28')).toBeVisible();
  await expect(field(page, 'Строк на странице')).toHaveValue('10');
  await expect(action(page, 'Запись 13а')).toHaveCount(0);
});

test('lost create, edit and delete responses use only GET to reconcile and preserve the edit intent', async ({ context, page }) => {
  const state = await fixture(context);
  await page.goto('/#entities');
  await expect(page.getByText('Сущностей пока нет')).toBeVisible();
  await createForm(page, 'Первая сущность');
  state.failure = 'unknown-negative';
  await action(page, 'Создать').click();
  await expect(page.getByRole('alert')).toContainText('Не удалось подтвердить результат');
  await expect(field(page, 'Название')).not.toBeEditable();
  await action(page, 'Проверить состояние').click();
  await expect(page.getByText('Сущность с этим кодом сейчас не найдена.')).toBeVisible();
  expect(writes(state)).toHaveLength(1);
  expect(state.calls.find(call => call.query.code)?.query.code).toBe('pervaya_sushchnost');
  state.failure = 'disconnect';
  await action(page, 'Создать').click();
  await expect(action(page, 'Проверить состояние')).toBeVisible();
  await action(page, 'Проверить состояние').click();
  await expect(dialog(page)).toHaveAccessibleName('Первая сущность');
  await expect(page.getByText('Показано текущее состояние сущности.')).toBeVisible();
  expect(writes(state)).toHaveLength(2);

  await action(page, 'Редактировать').click();
  await field(page, 'Название').fill('Черновик названия');
  state.failure = 'unknown-negative';
  await action(page, 'Сохранить').click();
  await expect(action(page, 'Проверить состояние')).toBeVisible();
  [...state.data.values()][0].description = 'Параллельное изменение';
  await action(page, 'Проверить состояние').click();
  await expect(page.getByRole('heading', { name: 'Текущее сохранённое состояние' })).toBeVisible();
  await expect(field(page, 'Название')).toHaveValue('Черновик названия');
  await expect(field(page, 'Описание')).toHaveValue('Параллельное изменение');
  expect(writes(state)).toHaveLength(3);
  await action(page, 'Сохранить').click();
  await expect(dialog(page)).toHaveAccessibleName('Черновик названия');
  expect(writes(state).at(-1).body).toEqual({ name: 'Черновик названия' });

  state.failure = 'unknown-committed';
  await action(page, 'Удалить').click();
  await action(page, 'Удалить сущность').click();
  await expect(action(page, 'Проверить состояние')).toBeVisible();
  await action(page, 'Проверить состояние').click();
  await expect(dialog(page)).toHaveCount(0);
  await expect(page.getByText('Сущность с этим идентификатором сейчас не найдена.')).toBeVisible();
  await expect(page.getByText('Сущностей пока нет')).toBeVisible();
  expect(writes(state).filter(call => call.method === 'DELETE')).toHaveLength(1);
});

async function reconcileUnknownPatchWithListFailure(page, context, listFailure = 'entities_unavailable') {
  const entity = fixtureEntity(1, 'Сохранённое название', 'saved_entity', 'Сохранённое описание');
  const state = await fixture(context, [entity]);
  await page.setViewportSize({ width: 1280, height: 800 });
  await page.goto('/#entities');
  await action(page, entity.name).click();
  await action(dialog(page), 'Редактировать').click();
  await field(dialog(page), 'Название').fill('Черновик названия');
  state.failure = 'unknown-negative';
  await action(dialog(page), 'Сохранить').click();
  await expect(dialog(page).getByRole('alert')).toContainText('Не удалось подтвердить результат');
  expect(writes(state)).toEqual([{
    method: 'PATCH', pathname: prefix + '/' + entity.id, query: {}, body: { name: 'Черновик названия' },
  }]);
  state.listFailure = listFailure;
  const beforeVerification = state.calls.length;
  await action(dialog(page), 'Проверить состояние').click();
  await expect(page.getByText('Не удалось загрузить список сущностей.', { exact: true })).toBeAttached();
  expect(state.calls.slice(beforeVerification).map(({ method, pathname }) => [method, pathname])).toEqual([
    ['GET', prefix + '/' + entity.id], ['GET', prefix],
  ]);
  return { state, entity };
}

async function expectReconciledDraft(page, entity) {
  const editor = dialog(page);
  await expect(editor).toHaveAccessibleName('Редактировать сущность');
  await expect(editor.getByRole('heading', { name: 'Текущее сохранённое состояние' })).toBeVisible();
  await expect(editor.getByRole('definition').filter({ hasText: entity.name })).toBeVisible();
  await expect(editor.getByRole('definition').filter({ hasText: entity.description })).toBeVisible();
  await expect(field(editor, 'Название')).toHaveValue('Черновик названия');
  await expect(action(editor, 'Сохранить')).toBeEnabled();
}

test('PATCH reconciliation keeps the saved state and draft after a list failure; retry is read-only', async ({ context, page }) => {
  const { state, entity } = await reconcileUnknownPatchWithListFailure(page, context);
  await expectReconciledDraft(page, entity);

  await page.keyboard.press('Escape');
  await expect(dialog(page)).toHaveAccessibleName('Отменить изменения?');
  await action(dialog(page), 'Продолжить редактирование').click();
  await expectReconciledDraft(page, entity);
  await page.keyboard.press('Escape');
  await action(dialog(page), 'Отменить изменения').click();
  await expect(dialog(page)).toHaveCount(0);

  state.listFailure = undefined;
  const beforeRetry = state.calls.length;
  await action(page, 'Повторить').click();
  await expect(action(page, entity.name)).toBeVisible();
  expect(state.calls.slice(beforeRetry).map(({ method, pathname }) => [method, pathname])).toEqual([['GET', prefix]]);
  expect(writes(state)).toHaveLength(1);
});

test('PATCH reconciliation draft is cleared on cross-tab session change after a list failure', async ({ context, page }) => {
  const { state, entity } = await reconcileUnknownPatchWithListFailure(page, context);
  await expectReconciledDraft(page, entity);

  const tab = await context.newPage();
  await tab.goto('/');
  await action(tab, 'Выйти').click();
  await expect(tab.getByRole('heading', { name: 'Вход в CRM', exact: true })).toBeVisible();
  await field(tab, 'Логин').fill(member.login);
  await field(tab, 'Пароль').fill('isolated test password');
  await action(tab, 'Войти').click();
  await expect(action(tab, 'Открыть свой профиль')).toBeVisible();
  await expect(page.locator('dialog')).toHaveCount(0);
  await expect(page.getByRole('alert')).toContainText('Нет доступа');
  await expect(page.getByText(entity.description, { exact: true })).toHaveCount(0);
  await expect(action(page, entity.name)).toHaveCount(0);
  expect(writes(state)).toHaveLength(1);
});

test('PATCH reconciliation clears the editor if the list cannot verify permission', async ({ context, page }) => {
  const { state, entity } = await reconcileUnknownPatchWithListFailure(page, context, 'permission_unavailable');
  await expect(page.locator('dialog')).toHaveCount(0);
  await expect(page.getByText(entity.description, { exact: true })).toHaveCount(0);
  expect(writes(state)).toHaveLength(1);
});

test('permission failure keeps data closed and retries a verified list', async ({ context, page }) => {
  const state = await fixture(context, [fixtureEntity(1, 'Сущность', 'a')]);
  state.unavailable = true;
  await page.goto('/#entities');
  await expect(page.getByRole('alert')).toContainText('Не удалось загрузить список сущностей');
  await expect(action(page, 'Создать сущность')).toHaveCount(0);
  state.unavailable = false;
  await action(page, 'Повторить').click();
  await expect(action(page, 'Сущность')).toBeVisible();
  await expect(nav(page)).toHaveAttribute('aria-current', 'page');
  state.unavailable = true;
  await action(page, 'Сущность').click();
  await expect(page.getByRole('alert')).toContainText('Не удалось загрузить список сущностей');
  await expect(action(page, 'Сущность')).toHaveCount(0);
  await expect(dialog(page)).toHaveCount(0);
  state.user = member;
  state.unavailable = false;
  await page.reload();
  await expect(page.getByRole('alert')).toContainText('Нет доступа');
  await expect(nav(page)).toHaveCount(0);
  expect(writes(state)).toHaveLength(0);
});

test('a closed card cannot be restored by a late response and old drafts cannot submit after cross-tab session change', async ({ context, page }) => {
  await context.addInitScript(() => { window.BroadcastChannel = undefined; });
  const state = await fixture(context, [fixtureEntity(1, 'Сущность', 'a')]);
  await page.goto('/#entities');
  state.delay = { entered: Promise.withResolvers(), release: Promise.withResolvers() };
  const delay = state.delay;
  await action(page, 'Сущность').click();
  await delay.entered.promise;
  await page.keyboard.press('Escape');
  await expect(dialog(page)).toHaveCount(0);
  await expect(action(page, 'Сущность')).toBeFocused();
  delay.release.resolve();
  state.delay = undefined;
  await createForm(page, 'Данные старой сессии');

  const tab = await context.newPage();
  await tab.goto('/');
  await action(tab, 'Выйти').click();
  await expect(tab.getByRole('heading', { name: 'Вход в CRM', exact: true })).toBeVisible();
  await field(tab, 'Логин').fill(member.login);
  await field(tab, 'Пароль').fill('isolated test password');
  await action(tab, 'Войти').click();
  await expect(action(tab, 'Открыть свой профиль')).toBeVisible();
  // Avoid relying on BroadcastChannel delivery or a visibility event for correctness.
  if (await dialog(page).isVisible()) await action(page, 'Создать').evaluate(button => button.click());
  await expect(dialog(page)).toHaveCount(0);
  await expect(page.getByRole('alert')).toContainText('Нет доступа');
  await expect(action(page, 'Сущность')).toHaveCount(0);
  expect(writes(state)).toHaveLength(0);
});
