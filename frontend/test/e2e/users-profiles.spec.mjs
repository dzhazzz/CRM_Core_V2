import { expect, test } from '@playwright/test';
import { join } from 'node:path';
import { createServer } from 'node:http';
import { once } from 'node:events';

const admin = 'bb000000-0000-4000-8000-000000000001';
const person = 'bb000000-0000-4000-8000-000000000002';
const newId = 'bb000000-0000-4000-8000-000000000003';
const date = '2026-11-27T07:24:00.000Z';
const picture = Buffer.from('UklGRjoAAABXRUJQVlA4IC4AAADQAQCdASoCAAIAAUAmJaACdLoB+AADsAD+8dyP/VofLQ+Wh+59/8guWF1xGAAA', 'base64');
const avatarFile = (name = 'original.webp') => ({ name, mimeType: 'image/webp', buffer: picture });
const profile = (id, login, firstName, lastName) => ({
  id, login, firstName, lastName, middleName: null, email: login + '@example.test', position: 'Аналитик',
  phone: '+79991234567', telegram: null, whatsapp: null, max: null, status: 'active', hasAvatar: false,
});
const getDialog = (page, name) => page.getByRole('dialog', { name, exact: true });
const button = (page, name) => page.getByRole('button', { name, exact: true });
const openCard = page => page.getByRole('button', { name: 'Открыть профиль: Волкова Мария', exact: true }).click();
test.beforeEach(({ page }) => page.setViewportSize({ width: 1280, height: 800 }));

async function fixture(context, options = {}) {
  const people = new Map([[admin, profile(admin, 'test.admin', 'Елена', 'Морозова')],
    [person, profile(person, 'test.member', 'Мария', 'Волкова')]]);
  let actor = options.actor ?? admin;
  let adminToken = 'A';
  let sessionGate;
  let sessionUnavailable = false;
  const token = () => (actor === admin ? adminToken : 'E').repeat(43);
  const expiresAt = new Date(Date.now() + 3600000).toISOString();
  const calls = [];
  const failures = new Map();
  const session = () => {
    const { id, login, firstName, lastName, middleName } = people.get(actor);
    return { user: { id, login, firstName, lastName, middleName }, csrfToken: token(), expiresAt };
  };
  const error = (route, status, code, rest) => route.fulfill({ status, json: { error: { code } }, ...rest });
  await context.route('**/api/v1/**', async route => {
    const req = route.request();
    const url = new URL(req.url());
    const path = url.pathname;
    const method = req.method();
    if (path.endsWith('/initial-setup/status')) return route.fulfill({ json: { completed: true } });
    if (path === '/api/v1/auth/session') {
      if (sessionGate) {
        const gate = sessionGate;
        sessionGate = undefined;
        gate.reached.resolve();
        await gate.released.promise;
        if (gate.fail) return error(route, 503, 'auth_unavailable');
      }
      if (sessionUnavailable) return error(route, 503, 'auth_unavailable');
      return actor ? route.fulfill({ json: session() }) : error(route, 401, 'session_required');
    }
    if (path === '/api/v1/auth/login') {
      actor = req.postDataJSON().login === 'test.admin' ? admin : person;
      return route.fulfill({ json: session() });
    }
    if (path === '/api/v1/auth/logout') { actor = null; return route.fulfill({ status: 204 }); }
    if (!actor) return error(route, 401, 'session_required');
    if (path === '/api/v1/users' && method === 'GET') {
      calls.push({ method, path, search: url.search });
      if (actor !== admin) return error(route, 403, 'permission_denied');
      const login = url.searchParams.get('login');
      if (login) await options.beforeLoginLookup?.();
      const items = [...people.values()].filter(item => !login || item.login.includes(login))
        .sort((a, b) => a.login.localeCompare(b.login)).map(item => ({ ...item, createdAt: date, lastLoginAt: null }));
      return route.fulfill({ json: { items, pageSize: Number(url.searchParams.get('pageSize') ?? 25), nextCursor: null, timeZone: 'UTC' } });
    }
    const parts = path.split('/');
    const destination = parts[4];
    const operation = parts[5];
    if (method === 'GET' && options.beforeRead) await options.beforeRead(destination, operation);
    if (method === 'GET') {
      calls.push({ method, path });
      const value = people.get(destination);
      if (!value) return error(route, 404, 'user_not_found');
      if (operation === 'avatar') return value.hasAvatar ? route.fulfill({ contentType: 'image/webp', body: picture })
        : error(route, 404, 'avatar_not_found');
      return route.fulfill({ json: value }).catch(() => undefined);
    }
    expect(req.headers()['x-crm-csrf']).toBe(token());
    const type = req.headers()['content-type'];
    if (options.wireUpload && method === 'POST' && path === '/api/v1/users') return route.continue();
    const form = type?.startsWith('multipart/form-data;') ?
      await new Response(req.postDataBuffer(), { headers: { 'content-type': type } }).formData() : null;
    const data = form ? Object.fromEntries(form) : req.postData() ? req.postDataJSON() : undefined;
    calls.push({ method, path, type, data });
    if (method === 'POST' && path === '/api/v1/users') await options.beforeCreateResponse?.();
    const planned = failures.get(method + ' ' + path);
    if (planned) {
      failures.delete(method + ' ' + path);
      if (planned === 'drop') return route.abort();
      return error(route, planned.status, planned.code, planned.headers ? { headers: planned.headers } : undefined);
    }
    if (path === '/api/v1/users') {
      if ([...people.values()].some(item => item.login === data.login)) return error(route, 409, 'login_conflict');
      const blank = profile(newId, data.login, data.firstName, data.lastName);
      people.set(newId, { ...blank, email: data.email, hasAvatar: Boolean(form) });
      return route.fulfill({ status: 201, json: { id: newId, login: data.login, status: 'active',
        createdAt: date, lastLoginAt: null, hasAvatar: Boolean(form) } });
    }
    if (operation === 'password-reset') return route.fulfill({ status: 204 });
    if (operation === 'avatar') {
      people.get(destination).hasAvatar = method === 'PUT';
      return route.fulfill({ status: 204 });
    }
    if (operation === 'status') {
      people.get(destination).status = data.status;
      return route.fulfill({ json: { id: destination, status: data.status } });
    }
    const updated = { ...people.get(destination), ...data };
    people.set(destination, updated);
    return route.fulfill({ json: updated });
  });
  return { calls, people, replaceAdminSession: () => { adminToken = 'I'; }, reject: (method, url, status, code, headers) => failures.set(method + ' ' + url, { status, code, headers }),
    setSessionUnavailable: value => { sessionUnavailable = value; },
    drop: (method, url) => failures.set(method + ' ' + url, 'drop'),
    holdSession: (fail = false) => {
      const reached = Promise.withResolvers();
      const released = Promise.withResolvers();
      sessionGate = { reached, released, fail };
      return { reached: reached.promise, release: released.resolve };
    } };
}

async function startCreate(page, url = '/#users') {
  await page.goto(url);
  await button(page, 'Создать').click();
  const dialog = getDialog(page, 'Создание пользователя');
  await expect(dialog).toBeVisible();
  return dialog;
}

const secret = '  synthetic password  ';
async function fillCreate(dialog, login = 'test.new') {
  await dialog.getByLabel('Фамилия', { exact: true }).fill('Соколова');
  await dialog.getByLabel('Имя', { exact: true }).fill('Анна');
  await dialog.getByLabel('Логин', { exact: true }).fill(login);
  await dialog.getByLabel('E-mail', { exact: true }).fill('New@example.test');
  await dialog.getByLabel('Пароль', { exact: true }).fill(secret);
}
async function openCrop(page, dialog, action = 'Загрузить', file = avatarFile()) {
  const menu = button(dialog, 'Действия с аватаром');
  if (await menu.getAttribute('aria-expanded') === 'false') await menu.click();
  const chooser = page.waitForEvent('filechooser');
  await button(dialog, action).click();
  await (await chooser).setFiles(file);
  const popup = getDialog(page, 'Кадрирование аватара');
  await expect(popup).toBeVisible();
  await expect(button(popup, 'Применить')).toBeEnabled();
  return popup;
}

async function crop(page, dialog, action = 'Загрузить') {
  const popup = await openCrop(page, dialog, action);
  const apply = button(popup, 'Применить');
  const frame = await popup.boundingBox();
  const applyBounds = await apply.boundingBox();
  expect(applyBounds.height).toBeGreaterThanOrEqual(40);
  expect(frame.x + frame.width - applyBounds.x - applyBounds.width).toBeLessThan(30);
  await shot(page, 'crop-1280x800');
  await apply.click();
  await expect(popup).toBeHidden();
}

async function shot(page, filename) {
  if (process.env.CRM_USERS_PROFILE_SCREENSHOTS && test.info().project.name === 'chromium') {
    await page.screenshot({ path: join(process.env.CRM_USERS_PROFILE_SCREENSHOTS, filename + '.png'), animations: 'disabled' });
  }
}

test('creates a user as JSON, preserves whitespace and draft on conflict, and refreshes the list', async ({ context, page }) => {
  const api = await fixture(context);
  const dialog = await startCreate(page);
  await shot(page, 'create-1280x800');
  await button(dialog, 'Создать').click();
  await expect(dialog.getByLabel('Фамилия', { exact: true })).toBeFocused();
  await fillCreate(dialog);
  await button(dialog, 'Выбрать страну: Россия (+7)').click();
  const countries = dialog.getByRole('combobox', { name: 'Поиск по названию страны или телефонному коду' });
  await countries.fill('+49');
  await countries.press('Enter');
  await dialog.getByLabel('Телефон', { exact: true }).fill('30123456');
  api.reject('POST', '/api/v1/users', 409, 'login_conflict');
  await button(dialog, 'Создать').click();
  await expect(dialog.getByText('Этот логин уже используется.')).toBeVisible();
  await expect(dialog.getByLabel('Пароль', { exact: true })).toHaveValue(secret);
  await dialog.getByLabel('Логин', { exact: true }).fill('test.corrected');
  await button(dialog, 'Создать').click();
  await expect(dialog).toBeHidden();
  await expect(page.getByRole('button', { name: 'Открыть профиль: Соколова Анна' })).toBeVisible();
  const posts = api.calls.filter(call => call.method === 'POST');
  expect(posts).toHaveLength(2);
  expect(posts[1]).toMatchObject({ type: 'application/json', data: { login: 'test.corrected', password: secret, email: 'New@example.test', phone: '+4930123456' } });
  expect(posts[1].data).not.toHaveProperty('role');
  expect(posts[1].data).not.toHaveProperty('avatar');
});

test('creates with the original multipart avatar and an approved crop', async ({ context, page, baseURL }) => {
  await fixture(context, { wireUpload: true });
  const captured = Promise.withResolvers();
  // Read the multipart body on the wire. WebKit's intercepted request omits file bytes.
  const server = createServer(async (req, res) => {
    try {
      if (req.method === 'POST' && req.url === '/api/v1/users') {
        const chunks = [];
        for await (const chunk of req) chunks.push(chunk);
        const type = req.headers['content-type'];
        const data = Object.fromEntries(await new Response(Buffer.concat(chunks), {
          headers: { 'content-type': type },
        }).formData());
        captured.resolve({ type, data });
        res.writeHead(201, { 'Content-Type': 'application/json' }).end(JSON.stringify({
          id: newId, login: data.login, status: 'active', createdAt: date, lastLoginAt: null, hasAvatar: true,
        }));
        return;
      }
      const upstream = await fetch(new URL(req.url, baseURL), { redirect: 'error' });
      res.writeHead(upstream.status, { 'Content-Type': upstream.headers.get('content-type') ?? 'text/plain' })
        .end(Buffer.from(await upstream.arrayBuffer()));
    } catch {
      res.writeHead(500).end();
    }
  }).listen(0, '127.0.0.1');
  await once(server, 'listening');
  try {
    const dialog = await startCreate(page, 'http://127.0.0.1:' + server.address().port + '/#users');
    await fillCreate(dialog);
    await crop(page, dialog);
    await expect(dialog.getByRole('img', { name: 'Предпросмотр аватара' })).toBeVisible();
    await button(dialog, 'Создать').click();
    await expect(dialog).toBeHidden();
    const request = await captured.promise;
    expect(request.type).toMatch(/^multipart\/form-data; boundary=/);
    expect(Object.keys(request.data).sort()).toEqual([
      'avatar', 'avatarCropSize', 'avatarCropX', 'avatarCropY', 'avatarImageHeight', 'avatarImageWidth',
      'email', 'firstName', 'lastName', 'login', 'password',
    ]);
    expect(request.data).toMatchObject({ avatarCropX: '0', avatarCropY: '0', avatarCropSize: '2', avatarImageWidth: '2', avatarImageHeight: '2' });
    expect(Buffer.from(await request.data.avatar.arrayBuffer())).toEqual(picture);
  } finally {
    server.close();
    server.closeAllConnections();
  }
});

test('U06-E04 disables creation until the selected crop is accepted', async ({ context, page }) => {
  const api = await fixture(context);
  const create = await startCreate(page);
  await fillCreate(create);
  const cropDialog = await openCrop(page, create);
  const verification = api.holdSession();
  const submit = button(create, 'Создать');
  try {
    await expect(submit).toBeDisabled();
    await button(cropDialog, 'Применить').click();
    await verification.reached;
    await expect(cropDialog).toBeVisible();
    await expect(submit).toBeDisabled();
    await expect(create.getByRole('img', { name: 'Предпросмотр аватара' })).toHaveCount(0);
    await create.locator('form').evaluate(form => form.requestSubmit());
    expect(api.calls.filter(call => call.method === 'POST')).toHaveLength(0);
  } finally { verification.release(); }
  await expect(cropDialog).toBeHidden();
  await expect(create.getByRole('img', { name: 'Предпросмотр аватара' })).toBeVisible();
  await expect(submit).toBeEnabled();
  expect(api.calls.filter(call => call.method === 'POST')).toHaveLength(0);
  await submit.click();
  await expect(create).toHaveCount(0);
  const posts = api.calls.filter(call => call.method === 'POST');
  expect(posts).toHaveLength(1);
  expect(posts[0].type).toMatch(/^multipart\/form-data; boundary=/);
  expect(posts[0].data.avatarCropSize).toBe('2');
});

test('U06-E04 locks zoom, movement and reapplying during acceptance', async ({ context, page }) => {
  const api = await fixture(context);
  const create = await startCreate(page);
  await fillCreate(create);
  const png = await page.evaluate(() => {
    const canvas = document.createElement('canvas');
    canvas.width = 320;
    canvas.height = 256;
    const pen = canvas.getContext('2d');
    pen.fillStyle = '#2F7049';
    pen.fillRect(0, 0, canvas.width, canvas.height);
    return canvas.toDataURL('image/png').split(',')[1];
  });
  const editor = await openCrop(page, create, 'Загрузить', { name: 'wide.png', mimeType: 'image/png', buffer: Buffer.from(png, 'base64') });
  const zoom = editor.getByRole('slider');
  const scene = editor.getByRole('group', { name: /^Положение изображения/ });
  const frame = scene.locator('.setup-crop-frame');
  const geometry = () => frame.evaluate(node => ['x', 'y', 'width'].map(name => node.getAttribute(name)));
  const apply = button(editor, 'Применить');
  await zoom.press('End');
  await expect(zoom).toHaveValue('800');
  await expect(frame).toHaveAttribute('width', '32');
  const beforeMove = await geometry();
  await scene.press('ArrowRight');
  const chosen = await geometry();
  expect(chosen).not.toEqual(beforeMove);
  const verification = api.holdSession();
  try {
    await apply.click();
    await verification.reached;
    await expect(apply).toBeDisabled();
    await expect(zoom).toBeDisabled();
    await expect(scene).toHaveAttribute('aria-disabled', 'true');
    await expect(scene).toHaveAttribute('tabindex', '-1');
    await expect(button(editor, 'Отмена')).toBeEnabled();
    await expect(button(editor, 'Закрыть окно кадрирования')).toBeEnabled();
    const pictureBounds = await scene.boundingBox();
    const sliderBounds = await zoom.boundingBox();
    const applyBounds = await apply.boundingBox();
    const x = pictureBounds.x + pictureBounds.width / 2;
    const y = pictureBounds.y + pictureBounds.height / 2;
    await page.mouse.move(x, y);
    await page.mouse.down();
    await page.mouse.move(x + 24, y + 24);
    await page.mouse.up();
    await scene.press('Shift+ArrowUp');
    await page.mouse.click(sliderBounds.x + 5, sliderBounds.y + sliderBounds.height / 2);
    await page.keyboard.press('Home');
    await page.mouse.click(applyBounds.x + applyBounds.width / 2, applyBounds.y + applyBounds.height / 2);
    await expect(editor).toBeVisible();
    await expect(zoom).toHaveValue('800');
    expect(await geometry()).toEqual(chosen);
    await expect(button(create, 'Создать')).toBeDisabled();
    expect(api.calls.filter(call => call.method === 'POST')).toHaveLength(0);
  } finally { verification.release(); }
  await expect(editor).toBeHidden();
  await expect(create.getByRole('img', { name: 'Предпросмотр аватара' })).toHaveAttribute('viewBox', [...chosen, chosen[2]].join(' '));
  await button(create, 'Создать').click();
  await expect(create).toHaveCount(0);
  const posts = api.calls.filter(call => call.method === 'POST');
  expect(posts).toHaveLength(1);
  expect(posts[0].data).toMatchObject({ avatarCropX: chosen[0], avatarCropY: chosen[1], avatarCropSize: chosen[2] });
  expect(posts[0].data.avatar.name).toBe('wide.png');
});

test('U06-E04 preserves the chosen crop when a transient error is followed by the same session', async ({ context, page }) => {
  const api = await fixture(context);
  const create = await startCreate(page);
  await fillCreate(create);
  const editor = await openCrop(page, create);
  const zoom = editor.getByRole('slider');
  const apply = button(editor, 'Применить');
  await zoom.press('End');
  await expect(zoom).toHaveValue('200');
  const frame = editor.locator('.setup-crop-frame');
  await expect(frame).toHaveAttribute('width', '1');
  const verification = api.holdSession(true);
  try {
    await apply.click();
    await verification.reached;
    await expect(apply).toBeDisabled();
  } finally { verification.release(); }
  await expect(editor.getByRole('alert')).toHaveText('Не удалось проверить сессию. Примените кадр повторно.');
  await expect(apply).toBeEnabled();
  await expect(zoom).toBeEnabled();
  await expect(zoom).toHaveValue('200');
  await expect(frame).toHaveAttribute('width', '1');
  await expect(button(create, 'Создать')).toBeDisabled();
  await expect(create.getByRole('img', { name: 'Предпросмотр аватара' })).toHaveCount(0);
  expect(api.calls.filter(call => call.method === 'POST')).toHaveLength(0);
  await apply.click();
  await expect(editor).toBeHidden();
  await expect(create.getByRole('img', { name: 'Предпросмотр аватара' })).toHaveAttribute('viewBox', / 1 1$/);
  await button(create, 'Создать').click();
  await expect(create).toHaveCount(0);
  const posts = api.calls.filter(call => call.method === 'POST');
  expect(posts).toHaveLength(1);
  expect(posts[0].data.avatarCropSize).toBe('1');
});

test('U06-E04 serializes removal and application without losing the replacement avatar', async ({ context, page }) => {
  const api = await fixture(context);
  const create = await startCreate(page);
  await fillCreate(create);
  const preview = create.getByRole('img', { name: 'Предпросмотр аватара' });
  const menu = button(create, 'Действия с аватаром');
  const submit = button(create, 'Создать');
  const posts = () => api.calls.filter(call => call.method === 'POST');
  const firstCrop = await openCrop(page, create);
  await button(firstCrop, 'Применить').click();
  await expect(preview).toBeVisible();
  await menu.click();

  const removal = api.holdSession();
  try {
    await button(create, 'Удалить').click();
    await removal.reached;
    await expect(menu).toBeDisabled();
    await expect(submit).toBeDisabled();
    await expect(preview).toBeVisible();
    await create.locator('form').evaluate(form => form.requestSubmit());
    expect(posts()).toHaveLength(0);
  } finally { removal.release(); }
  await expect(preview).toHaveCount(0);

  const replacement = await openCrop(page, create, 'Загрузить', avatarFile('replacement.webp'));
  const application = api.holdSession();
  try {
    await button(replacement, 'Применить').click();
    await application.reached;
    await expect(replacement).toBeVisible();
    await expect(submit).toBeDisabled();
    await create.locator('form').evaluate(form => form.requestSubmit());
    expect(posts()).toHaveLength(0);
  } finally { application.release(); }
  await expect(replacement).toBeHidden();
  await expect(preview).toBeVisible();
  await submit.click();
  await expect(create).toHaveCount(0);
  expect(posts()).toHaveLength(1);
  expect(posts()[0].type).toMatch(/^multipart\/form-data; boundary=/);
  expect(posts()[0].data.avatar.name).toBe('replacement.webp');
});

test('U06-E04 cancels application while session verification is in flight', async ({ context, page }) => {
  const api = await fixture(context);
  const create = await startCreate(page);
  await fillCreate(create);
  const firstCrop = await openCrop(page, create);
  await button(firstCrop, 'Применить').click();
  const preview = create.getByRole('img', { name: 'Предпросмотр аватара' });
  await expect(preview).toBeVisible();
  const replacement = await openCrop(page, create, 'Изменить', avatarFile('cancelled.webp'));
  const verification = api.holdSession();
  const submit = button(create, 'Создать');
  try {
    await button(replacement, 'Применить').click();
    await verification.reached;
    await expect(replacement).toBeVisible();
    await expect(submit).toBeDisabled();
    await button(replacement, 'Отмена').click();
    await expect(replacement).toBeHidden();
    await expect(submit).toBeEnabled();
    await expect(preview).toBeVisible();
  } finally { verification.release(); }
  const posts = () => api.calls.filter(call => call.method === 'POST');
  expect(posts()).toHaveLength(0);
  await submit.click();
  await expect(create).toHaveCount(0);
  expect(posts()).toHaveLength(1);
  expect(posts()[0].data.avatar.name).toBe('original.webp');
});

test('U06-E04 cancelling the crop leaves creation available without an avatar', async ({ context, page }) => {
  const api = await fixture(context);
  const create = await startCreate(page);
  await fillCreate(create);
  const cropDialog = await openCrop(page, create);
  await button(cropDialog, 'Отмена').click();
  await expect(cropDialog).toBeHidden();
  await expect(create.getByRole('img', { name: 'Предпросмотр аватара' })).toHaveCount(0);
  await expect(button(create, 'Создать')).toBeEnabled();
  await button(create, 'Создать').click();
  await expect(create).toHaveCount(0);
  const posts = api.calls.filter(call => call.method === 'POST');
  expect(posts).toHaveLength(1);
  expect(posts[0].type).toBe('application/json');
  expect(posts[0].data).not.toHaveProperty('avatar');
});

test('U06-E04 closes the form safely when removal cannot verify the session', async ({ context, page }) => {
  const api = await fixture(context);
  const create = await startCreate(page);
  const cropDialog = await openCrop(page, create);
  await button(cropDialog, 'Применить').click();
  await expect(create.getByRole('img', { name: 'Предпросмотр аватара' })).toBeVisible();
  const menu = button(create, 'Действия с аватаром');
  await menu.click();
  const verification = api.holdSession(true);
  try {
    await button(create, 'Удалить').click();
    await verification.reached;
    await expect(menu).toBeDisabled();
    await expect(button(create, 'Создать')).toBeDisabled();
  } finally { verification.release(); }
  await expect(create).toHaveCount(0);
  await expect(button(page, 'Повторить проверку')).toBeVisible();
  expect(api.calls.filter(call => call.method === 'POST')).toHaveLength(0);
});

for (const interruption of ['suspension', 'unconfirmed session', 'new session']) {
  test('U06-E04 discards the crop when verification ends in ' + interruption, async ({ context, page }) => {
    const api = await fixture(context);
    const create = await startCreate(page);
    const cropDialog = await openCrop(page, create);
    const verification = api.holdSession();
    try {
      await button(cropDialog, 'Применить').click();
      await verification.reached;
      await expect(cropDialog).toBeVisible();
      await expect(button(create, 'Создать')).toBeDisabled();
      if (interruption === 'suspension') {
        await page.evaluate(() => {
          Object.defineProperty(document, 'visibilityState', { configurable: true, value: 'hidden' });
          document.dispatchEvent(new Event('visibilitychange'));
        });
        await expect(create).toHaveCount(0);
      } else if (interruption === 'new session') {
        api.replaceAdminSession();
      } else {
        api.setSessionUnavailable(true);
      }
    } finally { verification.release(); }

    await expect(create).toHaveCount(0);
    if (interruption === 'unconfirmed session') {
      api.setSessionUnavailable(false);
      await button(page, 'Повторить проверку').click();
    }
    if (interruption === 'suspension') {
      await page.evaluate(() => {
        Object.defineProperty(document, 'visibilityState', { configurable: true, value: 'visible' });
        document.dispatchEvent(new Event('visibilitychange'));
      });
    }
    await button(page, 'Создать').click();
    await expect(create.getByRole('img', { name: 'Предпросмотр аватара' })).toHaveCount(0);
    await expect(button(create, 'Создать')).toBeEnabled();
    expect(api.calls.filter(call => call.method === 'POST')).toHaveLength(0);
  });
}

test('administrative card sends only changed profile fields and manages status, password and avatar separately', async ({ context, page }) => {
  const api = await fixture(context);
  await page.goto('/#users');
  await openCard(page);
  const card = getDialog(page, 'Карточка пользователя');
  await expect(card.getByText('Мария Волкова', { exact: true })).toBeVisible();
  await shot(page, 'card-1280x800');
  await button(card, 'Редактировать').click();
  await card.getByLabel('Должность', { exact: true }).fill('Редактор');
  await shot(page, 'edit-1280x800');
  await button(card, 'Сохранить').click();
  await expect(card.getByText('Профиль сохранён.', { exact: true })).toBeVisible();
  expect(api.calls.find(call => call.method === 'PATCH').data).toEqual({ position: 'Редактор' });

  await button(card, 'Деактивировать').click();
  let confirm = getDialog(page, 'Деактивировать пользователя');
  await expect(button(confirm, 'Отмена')).toBeFocused();
  await shot(page, 'disable-1280x800');
  await button(confirm, 'Деактивировать').click();
  await expect(card.getByText('Неактивен', { exact: true })).toBeVisible();
  await button(card, 'Активировать').click();
  confirm = getDialog(page, 'Активировать пользователя');
  await button(confirm, 'Активировать').click();
  await expect(card.getByText('✓ Активен', { exact: true })).toBeVisible();
  expect(api.calls.filter(call => call.path.endsWith('/status')).map(call => call.data.status)).toEqual(['disabled', 'active']);

  await button(card, 'Сбросить пароль').click();
  const reset = getDialog(page, 'Сбросить пароль');
  await reset.getByLabel('Новый пароль', { exact: true }).fill(secret);
  await shot(page, 'password-reset-1280x800');
  api.reject('POST', '/api/v1/users/' + person + '/password-reset', 429, 'auth_busy', { 'Retry-After': '1' });
  await button(reset, 'Сбросить пароль').click();
  await expect(reset.getByRole('alert')).toContainText('временно занята');
  await expect(button(reset, 'Сбросить пароль')).toBeDisabled();
  await expect(button(reset, 'Сбросить пароль')).toBeEnabled();
  await button(reset, 'Сбросить пароль').click();
  await expect(reset).toBeHidden();
  expect(api.calls.filter(call => call.path.endsWith('/password-reset')).at(-1).data).toEqual({ password: secret });

  await button(card, 'Действия с аватаром').click();
  await expect(button(card, 'Загрузить')).toBeVisible();
  await shot(page, 'avatar-menu-1280x800');
  await crop(page, card);
  await expect(card.getByRole('img', { name: 'Аватар', exact: true })).toBeVisible();
  const put = api.calls.find(call => call.method === 'PUT');
  expect(Object.keys(put.data).sort()).toEqual(['avatar','avatarCropSize','avatarCropX','avatarCropY','avatarImageHeight','avatarImageWidth']);
  await button(card, 'Действия с аватаром').click();
  await expect(button(card, 'Изменить')).toBeVisible();
  await crop(page, card, 'Изменить');
  await expect.poll(() => api.calls.filter(call => call.method === 'PUT').length).toBe(2);
  await expect(card.getByRole('img', { name: 'Аватар', exact: true })).toBeVisible();
  await button(card, 'Действия с аватаром').click();
  await button(card, 'Удалить').click();
  await shot(page, 'remove-avatar-1280x800');
  await button(getDialog(page, 'Удалить аватар'), 'Удалить').click();
  await expect(card.getByRole('img', { name: 'Аватар', exact: true })).toHaveCount(0);
  expect(api.calls.find(call => call.method === 'DELETE').data).toBeUndefined();
});

test('an ordinary user edits self and reads a disabled colleague by an employee link', async ({ context, page }) => {
  const api = await fixture(context, { actor: person });
  api.people.get(admin).status = 'disabled';
  await page.setViewportSize({ width: 390, height: 844 });
  await page.goto('/');
  await expect(page.getByRole('link', { name: 'Пользователи' })).toHaveCount(0);
  await button(page, 'Мой профиль').click();
  const self = getDialog(page, 'Мой профиль');
  await expect(self.getByText('Мария Волкова', { exact: true })).toBeVisible();
  await shot(page, 'self-390x844');
  const bounds = await self.boundingBox();
  expect(bounds).toEqual({ x: 0, y: 0, width: 390, height: 844 });
  await expect(button(self, 'Сбросить пароль')).toHaveCount(0);
  await button(self, 'Редактировать').click();
  await expect(self.getByLabel('Логин', { exact: true })).toHaveAttribute('readonly', '');
  await expect(self.getByLabel('E-mail', { exact: true })).toHaveAttribute('readonly', '');
  await expect(button(self, 'Выбрать страну')).toBeVisible();
  await expect(self.getByLabel('Телефон', { exact: true })).toHaveValue('+79991234567');
  await self.getByLabel('Имя', { exact: true }).fill('Марина');
  await button(self, 'Сохранить').click();
  await expect(self.getByText('Марина Волкова', { exact: true })).toBeVisible();
  expect(api.calls.find(call => call.method === 'PATCH').data).toEqual({ firstName: 'Марина' });
  await button(self, 'Закрыть').last().click();
  await expect(page.locator('.workspace-name')).toHaveText('Марина Волкова');
  await page.evaluate(id => { location.hash = 'profile/' + id; }, admin);
  const colleague = getDialog(page, 'Профиль коллеги');
  await expect(colleague.getByText('Неактивен', { exact: true })).toBeVisible();
  await expect(colleague.getByText('test.admin@example.test', { exact: true })).toBeVisible();
  await shot(page, 'colleague-390x844');
  await expect(button(colleague, 'Редактировать')).toHaveCount(0);
  await expect(button(colleague, 'Действия с аватаром')).toHaveCount(0);
});

test('U06-E03 keeps a +1 number with no inferred country and preserves it when a country is selected', async ({ context, page }) => {
  const api = await fixture(context, { actor: person });
  api.people.get(person).phone = '+12025550144';
  await page.goto('/');
  await button(page, 'Мой профиль').click();
  const self = getDialog(page, 'Мой профиль');
  await button(self, 'Редактировать').click();
  const phone = self.getByLabel('Телефон', { exact: true });
  await expect(phone).toHaveValue('+12025550144');
  await button(self, 'Выбрать страну').click();
  await self.getByRole('combobox', { name: 'Поиск по названию страны или телефонному коду' }).fill('+1');
  const country = self.getByRole('option', { name: /^(?:США|Соедин[её]нные Штаты) \+1$/ });
  await expect(country).toHaveAttribute('aria-selected', 'false');
  await country.click();
  await expect(phone).toHaveValue('2025550144');
  await self.getByLabel('Telegram', { exact: true }).fill('@demo');
  await button(self, 'Сохранить').click();
  await expect(self.getByText('+12025550144', { exact: true })).toBeVisible();
  expect(api.calls.filter(call => call.method === 'PATCH').map(call => call.data)).toEqual([{ telegram: '@demo' }]);

  await button(self, 'Редактировать').click();
  await expect(button(self, 'Выбрать страну')).toBeVisible();
  await phone.fill('+1 (202) 555-0145');
  await button(self, 'Сохранить').click();
  await expect(self.getByText('+12025550145', { exact: true })).toBeVisible();
  expect(api.calls.filter(call => call.method === 'PATCH').at(-1).data).toEqual({ phone: '+12025550145' });
});

for (const { number, country, input } of [
  { number: '+442012345678' },
  { number: '+590690123456' },
  { number: '+80012345678' },
  { number: '+4930123456', country: 'Германия (+49)', input: '30123456' },
  { number: '+81312345678', country: 'Япония (+81)', input: '312345678' },
]) {
  test('U06-E03 opens and preserves ' + number, async ({ context, page }) => {
    const api = await fixture(context, { actor: person });
    api.people.get(person).phone = number;
    await page.goto('/');
    await button(page, 'Мой профиль').click();
    const self = getDialog(page, 'Мой профиль');
    await button(self, 'Редактировать').click();
    await expect(button(self, country ? 'Выбрать страну: ' + country : 'Выбрать страну')).toBeVisible();
    await expect(self.getByLabel('Телефон', { exact: true })).toHaveValue(input ?? number);
    await button(self, 'Сохранить').click();
    await expect(self.getByText(number, { exact: true })).toBeVisible();
    expect(api.calls.filter(call => call.method === 'PATCH')).toHaveLength(0);
  });
}

test('protects dirty edits and restores keyboard focus after closing', async ({ context, page }) => {
  const api = await fixture(context);
  const dialog = await startCreate(page);
  await fillCreate(dialog);
  await page.keyboard.press('Escape');
  const confirm = getDialog(page, 'Несохранённые изменения');
  await expect(button(confirm, 'Продолжить редактирование')).toBeFocused();
  await page.keyboard.press('Escape');
  await expect(dialog.getByLabel('Имя', { exact: true })).toHaveValue('Анна');
  await page.keyboard.press('Escape');
  await button(confirm, 'Выйти без сохранения').click();
  await expect(dialog).toBeHidden();
  await expect(button(page, 'Создать')).toBeFocused();
  expect(api.calls.filter(call => call.method === 'POST')).toHaveLength(0);
});

test('unknown creation can be reconciled by exact login without automatic repost', async ({ context, page }) => {
  const api = await fixture(context);
  const dialog = await startCreate(page);
  await fillCreate(dialog, 'test.mem');
  api.drop('POST', '/api/v1/users');
  await button(dialog, 'Создать').click();
  const unknown = getDialog(page, 'Результат операции неизвестен');
  await expect(unknown).toBeVisible();
  await button(unknown, 'Проверить логин').click();
  await expect(unknown.getByText(/запись с точным логином не найдена/)).toBeVisible();
  expect(api.calls.filter(call => call.method === 'POST')).toHaveLength(1);
  expect(api.calls.some(call => call.search === '?login=test.mem&sortBy=login&pageSize=100')).toBe(true);
  await button(unknown, 'Вернуться к форме').click();
  await expect(dialog.getByLabel('Фамилия', { exact: true })).toHaveValue('Соколова');
  await expect(dialog.getByLabel('Пароль', { exact: true })).toHaveValue('');
  await expect(button(dialog, 'Создать')).toBeEnabled();
  expect(api.calls.filter(call => call.method === 'POST')).toHaveLength(1);
});

test('U06-E01 requires checking the submitted login after the create popup is reopened', async ({ context, page }) => {
  const api = await fixture(context);
  const postCount = () => api.calls.filter(call => call.method === 'POST').length;
  let lookupCount = 0;
  await context.route(url => url.pathname === '/api/v1/users' && url.searchParams.has('login'), async route => {
    expect(new URL(route.request().url()).searchParams.get('login')).toBe('test.mem');
    if (++lookupCount === 2) return route.fulfill({ status: 503, json: { error: { code: 'users_unavailable' } } });
    return route.fallback();
  });
  const create = await startCreate(page);
  await fillCreate(create, 'test.mem');
  api.reject('POST', '/api/v1/users', 503, 'user_create_outcome_unknown');
  await button(create, 'Создать').click();
  const unknown = getDialog(page, 'Результат операции неизвестен');
  await expect(unknown).toBeVisible();
  await button(unknown, 'Закрыть').last().click();
  await button(create, 'Отмена').click();
  await button(getDialog(page, 'Несохранённые изменения'), 'Выйти без сохранения').click();
  await expect(create).toHaveCount(0);
  expect(lookupCount).toBe(1);
  expect(postCount()).toBe(1);

  await button(page, 'Создать').click();
  await expect(unknown.getByText('test.mem', { exact: true })).toBeVisible();
  await button(unknown, 'Закрыть').last().click();
  await expect(create.getByLabel('Пароль', { exact: true })).toHaveValue('');
  await expect(button(create, 'Создать')).toBeDisabled();
  await button(create, 'Подробнее').click();
  await button(unknown, 'Проверить логин').click();
  await expect(unknown.getByText('Не удалось проверить логин.', { exact: true })).toBeVisible();
  await expect(button(unknown, 'Вернуться к форме')).toHaveCount(0);
  await button(unknown, 'Проверить логин').click();
  await expect(unknown.getByText(/запись с точным логином не найдена/)).toBeVisible();
  expect(lookupCount).toBe(3);
  expect(postCount()).toBe(1);

  await button(unknown, 'Вернуться к форме').click();
  await expect(button(create, 'Создать')).toBeEnabled();
  expect(postCount()).toBe(1);
  await fillCreate(create, 'test.mem');
  await button(create, 'Создать').click();
  await expect(create).toHaveCount(0);
  expect(postCount()).toBe(2);
  expect(lookupCount).toBe(4);
});

test('U06-E01 reports an exact match without inferring which request created it', async ({ context, page }) => {
  const api = await fixture(context);
  const create = await startCreate(page);
  await fillCreate(create, 'test.committed');
  api.reject('POST', '/api/v1/users', 503, 'user_create_outcome_unknown');
  await button(create, 'Создать').click();
  const unknown = getDialog(page, 'Результат операции неизвестен');
  await expect(unknown).toBeVisible();
  api.people.set(newId, profile(newId, 'test.committed', 'Анна', 'Соколова'));
  await button(unknown, 'Проверить логин').click();
  await expect(unknown.getByText(/найдена\. Это не подтверждает исход запроса или пароль/)).toBeVisible();
  await button(unknown, 'Вернуться к форме').click();
  await expect(create.getByText(/Исход предыдущего запроса и пароль не подтверждены/)).toBeVisible();
  await expect(create.getByLabel('Пароль', { exact: true })).toHaveValue('');
  expect(api.calls.filter(call => call.method === 'POST')).toHaveLength(1);
});

test('U06-E01 keeps the login when suspension closes a popup with a POST in flight', async ({ context, page }) => {
  const dispatched = Promise.withResolvers();
  const release = Promise.withResolvers();
  const api = await fixture(context, { beforeCreateResponse: async () => {
    dispatched.resolve();
    await release.promise;
  } });
  try {
    const create = await startCreate(page);
    await fillCreate(create, 'test.interrupted');
    api.reject('POST', '/api/v1/users', 503, 'user_create_outcome_unknown');
    await button(create, 'Создать').click();
    await dispatched.promise;
    await page.evaluate(() => {
      Object.defineProperty(document, 'visibilityState', { configurable: true, value: 'hidden' });
      document.dispatchEvent(new Event('visibilitychange'));
    });
    await expect(create).toHaveCount(0);
    release.resolve();
    await page.evaluate(() => {
      Object.defineProperty(document, 'visibilityState', { configurable: true, value: 'visible' });
      document.dispatchEvent(new Event('visibilitychange'));
    });
    await button(page, 'Создать').click();
    const unknown = getDialog(page, 'Результат операции неизвестен');
    await expect(unknown.getByText('test.interrupted', { exact: true })).toBeVisible();
    await button(unknown, 'Проверить логин').click();
    await expect(button(unknown, 'Вернуться к форме')).toBeVisible();
    expect(api.calls.filter(call => call.method === 'POST')).toHaveLength(1);
  } finally { release.resolve(); }
});

test('U06-E01 does not carry the unresolved login into a new session of the same administrator', async ({ context, page }) => {
  const api = await fixture(context);
  const create = await startCreate(page);
  await fillCreate(create, 'test.previous');
  api.reject('POST', '/api/v1/users', 503, 'user_create_outcome_unknown');
  await button(create, 'Создать').click();
  const unknown = getDialog(page, 'Результат операции неизвестен');
  await button(unknown, 'Закрыть').last().click();
  await button(create, 'Отмена').click();
  await button(getDialog(page, 'Несохранённые изменения'), 'Выйти без сохранения').click();

  await button(page, 'Выйти').click();
  await expect(page.getByRole('heading', { name: 'Вход в CRM', exact: true })).toBeVisible();
  api.replaceAdminSession();
  await page.getByLabel('Логин', { exact: true }).fill('test.admin');
  await page.getByLabel('Пароль', { exact: true }).fill(secret);
  await button(page, 'Войти').click();
  await button(page, 'Создать').click();
  await expect(unknown).toHaveCount(0);
  await expect(create.getByLabel('Логин', { exact: true })).toHaveValue('');
  await fillCreate(create);
  await button(create, 'Создать').click();
  await expect(create).toHaveCount(0);
  expect(api.calls.filter(call => call.method === 'POST')).toHaveLength(2);
  expect(api.calls.filter(call => new URLSearchParams(call.search).get('login') === 'test.previous')).toHaveLength(1);
  expect(api.calls.filter(call => new URLSearchParams(call.search).get('login') === 'test.new')).toHaveLength(1);
});

for (const reopen of ['reload', 'another tab']) {
  test('U06-E01 checks an occupied login after ' + reopen + ' in the same session', async ({ context, page }) => {
    const api = await fixture(context);
    const login = 'test.committed';
    const create = await startCreate(page);
    await fillCreate(create, login);
    api.reject('POST', '/api/v1/users', 503, 'user_create_outcome_unknown');
    await button(create, 'Создать').click();
    await expect(getDialog(page, 'Результат операции неизвестен')).toBeVisible();
    api.people.set(newId, profile(newId, login, 'Анна', 'Соколова'));

    const tab = reopen === 'reload' ? page : await context.newPage();
    if (tab === page) await page.reload();
    const reopened = await startCreate(tab);
    await fillCreate(reopened, login);
    await button(reopened, 'Создать').click();
    await expect(reopened.getByText('Этот логин уже используется.', { exact: true })).toBeVisible();

    const attemptCalls = api.calls.filter(call => call.method === 'POST' || new URLSearchParams(call.search).get('login') === login);
    expect(attemptCalls.map(call => call.method)).toEqual(['GET', 'POST', 'GET']);
  });
}

test('U06-E01 requires a complete login lookup before sending a POST', async ({ context, page }) => {
  const api = await fixture(context);
  const lookupPages = [];
  let unavailable = true;
  await context.route(url => url.pathname === '/api/v1/users' && url.searchParams.get('login') === 'test.mem', route => {
    const cursor = new URL(route.request().url()).searchParams.get('cursor');
    lookupPages.push(cursor);
    if (!unavailable) return route.fallback();
    if (cursor === 'fixture.cursor') return route.fulfill({ status: 503, json: { error: { code: 'users_unavailable' } } });
    const row = { ...api.people.get(person), login: 'other.test.member', createdAt: date, lastLoginAt: null };
    return route.fulfill({ json: { items: [row], nextCursor: 'fixture.cursor', timeZone: 'UTC', pageSize: 100 } });
  });

  const create = await startCreate(page);
  await fillCreate(create, 'test.mem');
  await button(create, 'Создать').click();
  await expect(create.getByRole('alert')).toContainText('Не удалось проверить логин');
  expect(lookupPages).toEqual([null, 'fixture.cursor']);
  expect(api.calls.filter(call => call.method === 'POST')).toHaveLength(0);

  unavailable = false;
  await button(create, 'Создать').click();
  await expect(create).toHaveCount(0);
  expect(lookupPages).toEqual([null, 'fixture.cursor', null]);
  expect(api.calls.filter(call => call.method === 'POST')).toHaveLength(1);
});

test('U06-E01 blocks the POST when the session changes during the lookup', async ({ context, page }) => {
  let api;
  let lookups = 0;
  api = await fixture(context, { beforeLoginLookup: () => { lookups++; api.replaceAdminSession(); } });
  const create = await startCreate(page);
  await fillCreate(create);
  await button(create, 'Создать').click();
  await expect(create).toHaveCount(0);
  await expect(page.locator('.workspace-name')).toHaveText('Елена Морозова');
  expect(lookups).toBe(1);
  expect(api.calls.filter(call => call.method === 'POST')).toHaveLength(0);
});

test('U06-E01 handles the server conflict when two tabs pass the lookup concurrently', async ({ context, page }) => {
  const bothLookedUp = Promise.withResolvers();
  const bothPosted = Promise.withResolvers();
  let lookups = 0;
  let posts = 0;
  const api = await fixture(context, {
    beforeLoginLookup: async () => {
      if (++lookups === 2) bothLookedUp.resolve();
      await bothLookedUp.promise;
    },
    beforeCreateResponse: async () => {
      if (++posts === 2) bothPosted.resolve();
      await bothPosted.promise;
    },
  });
  try {
    const peer = await context.newPage();
    const first = await startCreate(page);
    const second = await startCreate(peer);
    await fillCreate(first);
    await fillCreate(second);
    await Promise.all([button(first, 'Создать').click(), button(second, 'Создать').click()]);
    await expect.poll(async () => {
      const counts = await Promise.all([first, second].map(form =>
        form.getByText('Этот логин уже используется.', { exact: true }).count()));
      return counts[0] + counts[1];
    }).toBe(1);
    expect(await first.count() + await second.count()).toBe(1);
    const requests = api.calls.filter(call => call.method === 'POST' || new URLSearchParams(call.search).get('login') === 'test.new');
    expect(requests.map(call => call.method)).toEqual(['GET', 'GET', 'POST', 'POST']);
    expect([...api.people.values()].filter(item => item.login === 'test.new')).toHaveLength(1);
  } finally {
    bothLookedUp.resolve();
    bothPosted.resolve();
  }
});

test('unknown update keeps its outcome unconfirmed and explicitly rereads the profile', async ({ context, page }) => {
  const api = await fixture(context);
  await page.goto('/#users');
  await openCard(page);
  const card = getDialog(page, 'Карточка пользователя');
  await button(card, 'Редактировать').click();
  await card.getByLabel('Должность', { exact: true }).fill('Новая должность');
  api.reject('PATCH', '/api/v1/users/' + person, 503, 'user_update_outcome_unknown');
  await button(card, 'Сохранить').click();
  const unknown = getDialog(page, 'Результат операции неизвестен');
  await expect(unknown).toBeVisible();
  await shot(page, 'unknown-1280x800');
  await button(unknown, 'Обновить профиль').click();
  await expect(card.getByText(/Исход предыдущего запроса не подтверждён/)).toBeVisible();
  await expect(card.getByText('Аналитик', { exact: true }).first()).toBeVisible();
  expect(api.calls.filter(call => call.method === 'PATCH')).toHaveLength(1);
});

test('U06-E02 refreshes the filtered and sorted table after rereading an uncertain name change', async ({ context, page }) => {
  const api = await fixture(context);
  const path = '/api/v1/users/' + person;
  const listRequests = () => api.calls.filter(call => call.method === 'GET' && call.path === '/api/v1/users');
  let rejectNextRead = false;
  await context.route(url => url.pathname === path, route => {
    if (!rejectNextRead || route.request().method() !== 'GET') return route.fallback();
    rejectNextRead = false;
    return route.fulfill({ status: 503, json: { error: { code: 'users_unavailable' } } });
  });

  await page.goto('/#users');
  await button(page, 'Сортировка: Имя').click();
  await button(page, 'Фильтр: Фамилия').click();
  const filter = getDialog(page, 'Фильтр: Фамилия');
  await filter.getByLabel('Фильтр: Фамилия', { exact: true }).fill('Волкова');
  await button(filter, 'Применить').click();
  await openCard(page);
  const card = getDialog(page, 'Карточка пользователя');
  await button(card, 'Редактировать').click();
  await card.getByLabel('Имя', { exact: true }).fill('Марина');
  api.reject('PATCH', path, 503, 'user_update_outcome_unknown');
  await button(card, 'Сохранить').click();
  const unknown = getDialog(page, 'Результат операции неизвестен');
  await expect(unknown).toBeVisible();

  api.people.get(person).firstName = 'Марина';
  const readsBeforeReconciliation = listRequests().length;
  rejectNextRead = true;
  await button(unknown, 'Обновить профиль').click();
  await expect(card.getByRole('alert')).toBeVisible();
  expect(listRequests()).toHaveLength(readsBeforeReconciliation);

  await button(card, 'Повторить').click();
  await expect(card.getByRole('heading', { name: 'Марина Волкова', exact: true })).toBeVisible();
  await expect(card.getByText(/Исход предыдущего запроса не подтверждён/)).toBeVisible();
  await button(card, 'Закрыть').last().click();
  await expect(button(page, 'Открыть профиль: Волкова Марина')).toBeVisible();
  await expect(button(page, 'Фильтр: Фамилия (активен)')).toBeVisible();
  await expect(page.getByRole('columnheader', { name: 'Имя' })).toHaveAttribute('aria-sort', 'ascending');
  expect(listRequests()).toHaveLength(readsBeforeReconciliation + 1);
  expect(Object.fromEntries(new URLSearchParams(listRequests().at(-1).search))).toEqual({ lastName: 'Волкова', sortBy: 'firstName' });
  expect(api.calls.filter(call => call.method === 'PATCH' && call.path === path)).toHaveLength(1);
});

test('U06-E02 refreshes the header after rereading an uncertain deletion of the current avatar', async ({ context, page }) => {
  const api = await fixture(context);
  api.people.get(admin).hasAvatar = true;
  const path = '/api/v1/users/' + admin + '/avatar';
  const headerAvatar = page.locator('.workspace-top .workspace-avatar img');
  await page.goto('/#users');
  await expect(headerAvatar).toHaveJSProperty('naturalWidth', 2);
  await button(page, 'Мой профиль').click();
  const self = getDialog(page, 'Мой профиль');
  await expect(self.getByRole('img', { name: 'Аватар', exact: true })).toBeVisible();
  await button(self, 'Действия с аватаром').click();
  await button(self, 'Удалить').click();
  api.reject('DELETE', path, 503, 'avatar_update_outcome_unknown');
  await button(getDialog(page, 'Удалить аватар'), 'Удалить').click();
  const unknown = getDialog(page, 'Результат операции неизвестен');
  await expect(unknown).toBeVisible();

  api.people.get(admin).hasAvatar = false;
  await button(unknown, 'Обновить профиль').click();
  await expect(self.getByText(/Исход предыдущего запроса не подтверждён/)).toBeVisible();
  await expect(self.getByRole('img', { name: 'Аватар', exact: true })).toHaveCount(0);
  await button(self, 'Закрыть').last().click();
  await expect(headerAvatar).toHaveCount(0);
  await expect(page.locator('.workspace-top .workspace-avatar')).toHaveText('ЕМ');
  expect(api.calls.filter(call => call.method === 'DELETE' && call.path === path)).toHaveLength(1);
});

test('a replaced session of the same account cannot submit the previous draft', async ({ context, page }) => {
  const api = await fixture(context);
  const dialog = await startCreate(page);
  await fillCreate(dialog);
  api.replaceAdminSession();
  await button(dialog, 'Создать').click();
  await expect(dialog).toBeHidden();
  await expect(page.locator('.workspace-name')).toHaveText('Елена Морозова');
  expect(api.calls.filter(call => call.method === 'POST')).toHaveLength(0);
});

test('a late profile cannot publish after a peer changes the session', async ({ context, page }) => {
  const started = Promise.withResolvers();
  const release = Promise.withResolvers();
  const api = await fixture(context, { beforeRead: async (id, subpath) => {
    if (id === person && !subpath) { started.resolve(); await release.promise; }
  } });
  const peer = await context.newPage();
  try {
    await page.goto('/#users');
    await peer.goto('/');
    await openCard(page);
    await started.promise;
    await button(peer, 'Выйти').click();
    await expect.poll(() => peer.evaluate(async () => (await navigator.locks.query()).pending.some(lock =>
      lock.name === 'crm-auth-session' && lock.mode === 'exclusive'))).toBe(true);
    await page.evaluate(() => dispatchEvent(new PageTransitionEvent('pagehide', { persisted: true })));
    await expect(peer.getByRole('heading', { name: 'Вход в CRM', exact: true })).toBeVisible();
    await peer.getByLabel('Логин').fill('test.member');
    await peer.getByLabel('Пароль', { exact: true }).fill(secret);
    await button(peer, 'Войти').click();
    await expect(peer.locator('.workspace-name')).toHaveText('Мария Волкова');
    release.resolve();
    await page.evaluate(() => dispatchEvent(new PageTransitionEvent('pageshow', { persisted: true })));
    await expect(page.getByRole('alert')).toContainText('Нет доступа к разделу');
    await expect(page.getByRole('dialog')).toHaveCount(0);
    expect(api.calls.filter(call => ['PATCH', 'POST', 'PUT', 'DELETE'].includes(call.method))).toHaveLength(0);
  } finally { release.resolve(); }
});
