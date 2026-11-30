import { expect, test } from '@playwright/test';
import { join } from 'node:path';
import { createServer } from 'node:http';
import { once } from 'node:events';
import { createHash } from 'node:crypto';

const prefix = '/api/v1/initial-setup';
const options = { languages: ['ru'], currencies: ['RUB', 'EUR'], timeZones: ['UTC', 'Europe/Moscow'] };
const password = ' browser fixture é ';
const headings = { admin: 'Администратор', company: 'Компания' };

async function mockApi(page, { onPost, onStatus, onOptions, passThroughPost } = {}) {
  const calls = { status: 0, options: 0, posts: [] };
  await page.route(`**${prefix}/**`, async (route) => {
    const request = route.request();
    switch (new URL(request.url()).pathname) {
      case `${prefix}/status`:
        ++calls.status;
        return onStatus ? onStatus(route, calls) : route.fulfill({ json: { completed: false } });
      case `${prefix}/options`:
        ++calls.options;
        return onOptions ? onOptions(route) : route.fulfill({ json: options });
      case `${prefix}/complete`: {
        if (passThroughPost) return route.continue();
        const headers = request.headers();
        const form = await new Response(request.postDataBuffer(), { headers }).formData();
        calls.posts.push({ body: Object.fromEntries(form), parts: [...form.keys()], headers });
        return onPost ? onPost(route, calls) : route.fulfill({ json: { completed: true } });
      }
      default: return route.abort();
    }
  });
  return calls;
}

async function fillAdmin(page) {
  await page.getByLabel('Логин').fill('first.admin');
  await page.getByLabel('E-mail').fill('  ИРИНА@ПРИМЕР.РФ  ');
  await page.getByLabel('Фамилия').fill('  Примерова  ');
  await page.getByLabel('Имя', { exact: true }).fill('  Ирина  ');
  await page.getByLabel('Пароль', { exact: true }).fill(password.replace('é', 'e\u0301'));
}

async function next(page) {
  await page.getByRole('button', { name: 'Далее' }).click();
  await expect(page.getByRole('heading', { name: headings.company })).toBeVisible();
}

async function fillCompany(page) {
  await page.getByLabel('Название компании').fill('  Пример CRM  ');
  await page.getByLabel('Основная валюта').selectOption('RUB');
  await page.getByLabel('Часовой пояс').selectOption('UTC');
}

async function readyToPost(page) {
  await page.goto('/');
  await fillAdmin(page);
  await next(page);
  await fillCompany(page);
}

const finish = (page) => page.getByRole('button', { name: 'Завершить настройку' });
const error = (route, status, code, fields) => route.fulfill({ status, json: { error: { code, fields } } });

for (const [layout, viewport] of Object.entries({
  desktop: { width: 1280, height: 800 },
  mobile: { width: 390, height: 844 },
})) {
  test(`React wizard mounts and fits the ${layout} viewport`, async ({ page }) => {
    const errors = [];
    const assets = [];
    page.on('pageerror', (failure) => errors.push(failure.message));
    page.on('response', (response) => {
      const path = new URL(response.url()).pathname;
      if (path.startsWith('/assets/')) assets.push({ path, status: response.status() });
    });
    await mockApi(page);
    await page.setViewportSize(viewport);
    const response = await page.goto('/');
    expect(response?.status()).toBe(200);
    await expect(page.locator('html')).toHaveAttribute('lang', 'ru');
    await expect(page.getByText('CRM_Core_V2', { exact: true })).toBeVisible();
    await expect(page.getByRole('heading', { name: headings.admin })).toBeVisible();
    await expect(page.getByRole('button', { name: 'Далее' })).toHaveCSS('background-color', 'rgb(32, 85, 186)');
    const context = page.getByRole('complementary', { name: 'Первоначальная настройка CRM' });
    const work = page.getByRole('main');
    const steps = context.getByRole('list', { name: 'Шаги настройки' });
    const admin = steps.getByRole('listitem').filter({ hasText: headings.admin });
    const company = steps.getByRole('listitem').filter({ hasText: headings.company });
    await expect(context).toBeVisible();
    await expect(work.getByRole('heading', { name: headings.admin })).toBeVisible();
    await expect(admin).toHaveAttribute('aria-current', 'step');
    await expect(company).toContainText('Предстоит');
    await expect(steps.getByRole('button')).toHaveCount(0);
    if (layout === 'desktop') {
      const sidebar = await context.boundingBox();
      const main = await work.boundingBox();
      const header = await page.getByRole('banner').boundingBox();
      expect(header.height).toBe(60);
      expect(sidebar.width).toBe(304);
      expect(sidebar.y).toBe(header.y + header.height);
      expect(main.x).toBe(sidebar.x + sidebar.width);
      expect(main.y).toBe(sidebar.y);
      expect((await company.boundingBox()).y).toBeGreaterThan((await admin.boundingBox()).y);
      await expect(context).toHaveCSS('background-color', 'rgb(237, 241, 248)');
      await expect(work).toHaveCSS('background-color', 'rgb(255, 255, 255)');
      await expect(admin.locator('.setup-step-number')).toHaveCSS('background-color', 'rgb(32, 85, 186)');
      await expect(context).toHaveCSS('background-image', /linear-gradient/);
      await expect(work.getByRole('heading', { name: headings.admin })).toHaveCSS('font-size', '34px');
      await expect(work.locator('.setup-heading-icon')).toHaveCSS('width', '72px');
      const panel = await work.locator('.setup-panel').boundingBox();
      const login = await work.getByLabel('Логин', { exact: true }).boundingBox();
      const actions = work.locator('fieldset .actions');
      const footer = await actions.boundingBox();
      expect(panel.x).toBe(348);
      expect(panel.width).toBe(840);
      expect(login.x).toBe(panel.x);
      expect(login.width).toBe(750);
      expect(footer.width).toBe(panel.width);
      expect(footer.y).toBeGreaterThan(viewport.height);
      expect(await page.evaluate(() => document.documentElement.scrollHeight)).toBeGreaterThan(viewport.height);
      await expect(actions).toHaveCSS('border-top-width', '1px');
      await expect(actions.getByRole('button', { name: 'Далее' })).toHaveCSS('height', '48px');
      await expect(actions.getByRole('button', { name: 'Далее' })).toHaveCSS('border-top-left-radius', '8px');
      for (const control of await work.locator('input:not([hidden]):not([type="tel"]), .password-field button').all()) {
        await expect(control).toHaveCSS('height', '40px');
        await expect(control).toHaveCSS('border-top-left-radius', '8px');
      }
      await expect(work.locator('.setup-phone-control')).toHaveCSS('height', '40px');
      await expect(work.locator('.setup-form-group > h2')).toHaveText(['Учётные данные', 'Основная информация', 'Контакты', 'Аватар']);
    }
    expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(viewport.width);
    await fillAdmin(page);
    await next(page);
    await expect(company).toHaveAttribute('aria-current', 'step');
    await expect(admin).toContainText('Завершён');
    if (layout === 'desktop') {
      for (const field of await work.locator('input, select').all()) {
        await expect(field).toHaveCSS('height', '40px');
        await expect(field).toHaveCSS('border-top-left-radius', '8px');
      }
      for (const button of await work.locator('fieldset .actions button').all()) {
        await expect(button).toHaveCSS('height', '48px');
        await expect(button).toHaveCSS('border-top-left-radius', '8px');
      }
    }
    expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(viewport.width);
    await page.getByRole('button', { name: 'Назад' }).click();
    await expect(admin).toHaveAttribute('aria-current', 'step');
    await expect(company).toContainText('Предстоит');
    expect(assets.some(({ path, status }) => path.endsWith('.js') && status === 200)).toBe(true);
    expect(assets.some(({ path, status }) => path.endsWith('.css') && status === 200)).toBe(true);
    expect(errors).toEqual([]);
  });
}

test('two steps retain the draft, show field errors and send one explicit POST', async ({ page, context }) => {
  const calls = await mockApi(page, { onPost: async (route) => {
    await new Promise((resolve) => setTimeout(resolve, 120));
    await route.fulfill({ json: { completed: true } });
  } });
  await page.goto('/');
  const nextButton = page.getByRole('button', { name: 'Далее' });
  await nextButton.focus();
  await page.keyboard.press('Enter');
  await expect(page.getByLabel('Логин')).toBeFocused();
  await expect(page.getByLabel('Логин')).toHaveAttribute('aria-invalid', 'true');
  await fillAdmin(page);
  const credential = page.getByLabel('Пароль', { exact: true });
  await expect(credential).toHaveAttribute('autocomplete', 'new-password');
  await expect(page.getByLabel('Подтверждение пароля', { exact: true })).toHaveCount(0);
  await page.getByRole('button', { name: 'Показать пароль', exact: true }).click();
  await expect(credential).toHaveAttribute('type', 'text');
  await page.getByRole('button', { name: 'Скрыть пароль', exact: true }).click();
  await expect(credential).toHaveAttribute('type', 'password');
  await next(page);
  await expect(page.getByLabel('Язык')).toHaveValue('ru');
  await expect(page.getByLabel('Основная валюта')).toHaveValue('');
  await expect(page.locator('#timeZone optgroup[label="Европа"]')).toHaveCount(1);
  await fillCompany(page);
  await page.getByRole('button', { name: 'Назад' }).click();
  await expect(credential).toHaveValue(password.replace('é', 'e\u0301'));
  await next(page);
  await expect(page.getByLabel('Название компании')).toHaveValue('  Пример CRM  ');
  await finish(page).evaluate((button) => {
    button.click();
    button.click();
  });
  await expect(page.getByRole('heading', { name: 'Настройка завершена' })).toBeVisible();
  await expect(page.getByText('Войдите в CRM, чтобы начать работу.')).toBeVisible();
  const continueButton = page.getByRole('button', { name: 'Перейти ко входу' });
  const actions = page.locator('.setup-result .actions');
  await expect(actions).toHaveCSS('border-block-start-width', '1px');
  await expect(actions).toHaveCSS('border-block-start-color', 'rgb(226, 226, 226)');
  await expect(continueButton).toHaveCSS('height', '48px');
  const panelRect = await actions.boundingBox();
  const buttonRect = await continueButton.boundingBox();
  expect(buttonRect.x + buttonRect.width).toBeCloseTo(panelRect.x + panelRect.width);
  const screenshots = process.env.CRM_AUTH_SCREENSHOTS_DIR;
  if (screenshots && test.info().project.name === 'chromium') {
    await page.setViewportSize({ width: 1280, height: 800 });
    await page.screenshot({ path: join(screenshots, '08-setup-complete.png'), animations: 'disabled' });
  }
  await expect(page.getByRole('complementary')).toBeVisible();
  await expect(page.getByRole('list', { name: 'Шаги настройки' })).toHaveCount(0);
  await expect(credential).toHaveCount(0);
  expect(calls.posts).toHaveLength(1);
  expect(calls.posts[0].body).toEqual({
    login: 'first.admin', lastName: 'Примерова', firstName: 'Ирина', email: 'ИРИНА@ПРИМЕР.РФ', password, companyName: 'Пример CRM',
    language: 'ru', baseCurrency: 'RUB', timeZone: 'UTC',
  });
  expect(calls.posts[0].headers['x-crm-setup']).toBe('1');
  expect(calls.posts[0].headers['content-type']).toMatch(/^multipart\/form-data; boundary=/);
  expect(calls.posts[0].parts).toHaveLength(9);
  expect(await page.evaluate(() => [localStorage.length, sessionStorage.length])).toEqual([0, 0]);
  expect(await context.cookies()).toEqual([]);
  await page.route('**/api/v1/auth/session', (route) => error(route, 401, 'session_required'));
  await continueButton.click();
  await expect(page.getByRole('heading', { name: 'Вход в CRM' })).toBeVisible();
});

test('409 closes the wizard and reopening an already configured CRM never loads options', async ({ page }) => {
  const calls = await mockApi(page, {
    onPost: (route) => error(route, 409, 'setup_completed'),
    onStatus: (route, calls) => route.fulfill({ json: { completed: calls.status > 1 } }),
  });
  await readyToPost(page);
  await finish(page).click();
  await expect(page.getByRole('heading', { name: 'CRM уже настроена' })).toBeVisible();
  await expect(page.getByRole('complementary')).toBeVisible();
  await expect(page.getByRole('list', { name: 'Шаги настройки' })).toHaveCount(0);
  await page.route('**/api/v1/auth/session', (route) => error(route, 401, 'session_required'));
  await page.reload();
  await expect(page.getByRole('heading', { name: 'Вход в CRM' })).toBeVisible();
  expect(calls.options).toBe(1);
  expect(calls.posts).toHaveLength(1);
});

test('422 focuses a known field on the previous step and hides unknown details', async ({ page }) => {
  await mockApi(page, { onPost: (route) => error(route, 422, 'validation_failed', [
    { field: 'login', code: 'invalid_format' }, { field: 'internal-db-field', code: 'invalid_format' },
  ]) });
  await readyToPost(page);
  await finish(page).click();
  await expect(page.getByLabel('Логин')).toBeFocused();
  await expect(page.getByRole('main').getByText('Проверьте формат логина.')).toBeVisible();
  await expect(page.getByText('internal-db-field')).toHaveCount(0);
});

test('country search is keyboard accessible and the chosen code is sent in E.164', async ({ page }) => {
  const calls = await mockApi(page);
  await page.goto('/');
  await fillAdmin(page);
  const country = page.getByRole('button', { name: /Выбрать страну/ });
  await expect(country).toHaveAccessibleName(/Россия.*\+7/);
  await country.press('Enter');
  const search = page.getByRole('combobox', { name: /Поиск по названию страны/ });
  await expect(search).toBeFocused();
  await search.fill('Сингапур');
  await expect(page.getByRole('option')).toHaveCount(1);
  await expect(page.getByRole('option')).toContainText('+65');
  await search.press('Enter');
  await expect(country).toBeFocused();
  await country.click();
  await search.fill('+44');
  await expect(page.getByRole('option', { name: /Великобритания/ })).toBeVisible();
  await search.press('Escape');
  await expect(search).toHaveCount(0);
  await page.getByLabel('Телефон', { exact: true }).fill('8123-4567');
  await next(page);
  await fillCompany(page);
  await finish(page).click();
  await expect(page.getByRole('heading', { name: 'Настройка завершена' })).toBeVisible();
  expect(calls.posts[0].body.phone).toBe('+6581234567');
});

function orientJpeg(buffer, orientation) {
  const marker = Buffer.from([
    0xff, 0xe1, 0, 34, 69, 120, 105, 102, 0, 0,
    73, 73, 42, 0, 8, 0, 0, 0, 1, 0, 0x12, 1, 3, 0, 1, 0, 0, 0, orientation, 0, 0, 0, 0, 0, 0, 0,
  ]);
  return Buffer.concat([buffer.subarray(0, 2), marker, buffer.subarray(2)]);
}

// WebKit's request inspector may omit the File bytes. Read the upload from the HTTP receiver.
const uploadTest = test.extend({
  receiver: async ({ baseURL }, use) => {
    const posts = [];
    const server = createServer(async (request, response) => {
      try {
        if (request.method === 'POST' && request.url === `${prefix}/complete`) {
          const chunks = [];
          for await (const chunk of request) chunks.push(chunk);
          const wire = new Response(Buffer.concat(chunks), { headers: { 'Content-Type': request.headers['content-type'] } });
          posts.push(Object.fromEntries(await wire.formData()));
          response.writeHead(200, { 'Content-Type': 'application/json' });
          response.end('{"completed":true}');
          return;
        }
        const asset = new URL(baseURL);
        const path = new URL(request.url, 'http://127.0.0.1');
        asset.pathname = path.pathname;
        asset.search = path.search;
        const result = await fetch(asset);
        response.writeHead(result.status, { 'Content-Type': result.headers.get('content-type') ?? 'application/octet-stream' });
        response.end(Buffer.from(await result.arrayBuffer()));
      } catch {
        response.writeHead(500).end();
      }
    }).listen(0, '127.0.0.1');
    await once(server, 'listening');
    try {
      await use({ posts, url: `http://127.0.0.1:${server.address().port}/` });
    } finally {
      const closed = once(server, 'close');
      server.close();
      server.closeAllConnections();
      await closed;
    }
  },
});

uploadTest('avatar preview applies EXIF 1–8 once, preserves replacement on cancel and posts the original bytes', async ({ page, receiver }) => {
  await mockApi(page, { passThroughPost: true });
  await page.goto(receiver.url);
  await fillAdmin(page);
  const encoded = await page.evaluate(() => {
    const canvas = Object.assign(document.createElement('canvas'), { width: 120, height: 80 });
    const context = canvas.getContext('2d');
    for (const [x, y, color] of [[0, 0, '#f00'], [60, 0, '#0f0'], [0, 40, '#00f'], [60, 40, '#ff0']]) {
      context.fillStyle = color;
      context.fillRect(x, y, 60, 40);
    }
    return canvas.toDataURL('image/jpeg', 1).split(',')[1];
  });
  const jpeg = Buffer.from(encoded, 'base64');
  const expected = ['RGBY', 'GRYB', 'YBGR', 'BYRG', 'RBGY', 'BRYG', 'YGBR', 'GYRB'];
  const file = page.locator('input[type="file"]');
  const dialog = page.getByRole('dialog', { name: 'Кадрирование аватара' });
  const scene = dialog.locator('.setup-crop-scene');
  let source;
  for (let orientation = 1; orientation <= 8; orientation++) {
    source = orientJpeg(jpeg, orientation);
    await file.setInputFiles({ name: 'original.jpg', mimeType: 'image/jpeg', buffer: source });
    await expect(dialog).toBeVisible();
    await expect(dialog.getByRole('button', { name: 'Применить' })).toBeEnabled();
    const screenshot = await scene.screenshot({ animations: 'disabled' });
    const pixels = await page.evaluate(async (data) => {
      const image = new Image();
      image.src = `data:image/png;base64,${data}`;
      await image.decode();
      const canvas = Object.assign(document.createElement('canvas'), { width: image.width, height: image.height });
      const context = canvas.getContext('2d');
      context.drawImage(image, 0, 0);
      return [[.25,.25],[.75,.25],[.25,.75],[.75,.75]].map(([x,y]) => {
        const [r,g,b] = context.getImageData(Math.floor(x * image.width), Math.floor(y * image.height), 1, 1).data;
        return r > 200 && g > 200 ? 'Y' : r > 200 ? 'R' : g > 200 ? 'G' : b > 200 ? 'B' : '?';
      }).join('');
    }, screenshot.toString('base64'));
    expect(pixels, `EXIF ${orientation}`).toBe(expected[orientation - 1]);
    if (orientation < 8) {
      await page.keyboard.press('Escape');
      await expect(dialog).toHaveCount(0);
    }
  }
  const frame = scene.locator('.setup-crop-frame');
  const position = await frame.boundingBox();
  const slider = dialog.getByRole('slider');
  await slider.press('End');
  await scene.focus();
  await page.keyboard.press('ArrowUp');
  const movedFrame = await frame.boundingBox();
  for (const dimension of ['x', 'y', 'width', 'height']) {
    expect(movedFrame[dimension]).toBeCloseTo(position[dimension], 1);
  }
  const [x, y, size] = await Promise.all(['x', 'y', 'width'].map(name => frame.getAttribute(name)));
  await dialog.getByRole('button', { name: 'Применить' }).click();
  await expect(page.getByRole('img', { name: 'Предпросмотр аватара' })).toBeVisible();
  await expect(page.getByRole('button', { name: 'Заменить' })).toBeFocused();
  await file.setInputFiles({ name: 'replacement.jpg', mimeType: 'image/jpeg', buffer: jpeg });
  await dialog.getByRole('button', { name: 'Отмена' }).click();
  await next(page);
  await fillCompany(page);
  await finish(page).click();
  await expect(page.getByRole('heading', { name: 'Настройка завершена' })).toBeVisible();
  expect(receiver.posts).toHaveLength(1);
  const { avatar, ...body } = receiver.posts[0];
  expect(body).toMatchObject({ avatarCropX: x, avatarCropY: y, avatarCropSize: size, avatarImageWidth: '80', avatarImageHeight: '120' });
  expect(avatar.name).toBe('original.jpg');
  expect(avatar.size).toBe(source.length);
  const digest = value => createHash('sha256').update(value).digest('hex');
  expect(digest(Buffer.from(await avatar.arrayBuffer()))).toBe(digest(source));
});

test('429 and a definite 503 show errors without automatically sending another request', async ({ page }) => {
  const calls = await mockApi(page, { onPost: (route, calls) => calls.posts.length === 1
    ? error(route, 429, 'setup_busy') : error(route, 503, 'database_unavailable') });
  await readyToPost(page);
  await finish(page).click();
  await expect(page.getByRole('alert')).toContainText('другая попытка');
  await expect(page.getByRole('main').getByRole('alert')).toBeVisible();
  expect(calls.posts).toHaveLength(1);
  await finish(page).click();
  await expect(page.getByRole('alert')).toContainText('База данных временно недоступна');
  expect(calls.posts).toHaveLength(2);
  expect(calls.status).toBe(1);
});

for (const [name, reply] of Object.entries({
  'empty 200': (route) => route.fulfill({ status: 200, contentType: 'application/json', body: '' }),
  'HTML 200': (route) => route.fulfill({ status: 200, contentType: 'text/html', body: '<html>proxy</html>' }),
  'connection loss': (route) => route.abort(),
  'unknown 503': (route) => error(route, 503, 'setup_outcome_unknown'),
})) {
  test(`${name} reconciles via GET and clears the password before a manual retry`, async ({ page }) => {
    const calls = await mockApi(page, { onPost: reply });
    await readyToPost(page);
    await finish(page).click();
    await expect(page.getByRole('heading', { name: 'Проверка результата настройки' })).toBeVisible();
    await expect(page.getByRole('main').getByRole('status')).toBeVisible();
    await page.getByRole('button', { name: 'Вернуться к форме' }).click();
    await expect(page.getByLabel('Пароль', { exact: true })).toBeFocused();
    await expect(page.getByLabel('Пароль', { exact: true })).toHaveValue('');
    expect(calls.status).toBe(2);
    expect(calls.posts).toHaveLength(1);
  });
}

test('an unavailable reconciliation remains read-only, a later completed status is already configured', async ({ page }) => {
  const calls = await mockApi(page, { onPost: (route) => route.abort(), onStatus: (route, calls) =>
    calls.status === 2 ? error(route, 503, 'database_unavailable') : route.fulfill({ json: { completed: calls.status > 2 } }) });
  await readyToPost(page);
  await finish(page).click();
  await expect(page.getByRole('alert')).toContainText('пока не удалось');
  await expect(finish(page)).toHaveCount(0);
  await page.getByRole('button', { name: 'Проверить статус' }).click();
  await expect(page.getByRole('heading', { name: 'CRM уже настроена' })).toBeVisible();
  expect(calls.posts).toHaveLength(1);
});

test('status failure keeps the form closed until a successful retry', async ({ page }) => {
  const calls = await mockApi(page, { onStatus: (route, calls) =>
    calls.status === 1 ? route.abort() : route.fulfill({ json: { completed: false } }) });
  await page.goto('/');
  await expect(page.getByRole('heading', { name: 'CRM временно недоступна' })).toBeVisible();
  await expect(page.getByLabel('Логин')).toHaveCount(0);
  expect(calls.options).toBe(0);
  await page.getByRole('button', { name: 'Повторить проверку' }).click();
  await expect(page.getByRole('heading', { name: headings.admin })).toBeVisible();
});

test('history lifecycle clears the live form, rechecks status and ignores a late POST response', async ({ page }) => {
  let release;
  const pending = new Promise((resolve) => { release = resolve; });
  const calls = await mockApi(page, { onPost: async (route) => {
    await pending;
    await route.fulfill({ json: { completed: true } }).catch(() => {});
  } });
  await readyToPost(page);
  await finish(page).click();
  await expect.poll(() => calls.posts.length).toBe(1);
  try {
    await page.evaluate(() => window.dispatchEvent(new PageTransitionEvent('pagehide', { persisted: true })));
    await expect(finish(page)).toHaveCount(0);
    await page.evaluate(() => window.dispatchEvent(new PageTransitionEvent('pageshow', { persisted: true })));
    await expect(page.getByRole('heading', { name: headings.admin })).toBeVisible();
  } finally {
    release();
  }
  await expect(page.getByLabel('Пароль', { exact: true })).toHaveValue('');
  expect(calls.status).toBe(2);
  expect(calls.options).toBe(2);
  expect(calls.posts).toHaveLength(1);
});

test('browser back revisits the wizard with a fresh status and empty passwords', async ({ page }) => {
  const calls = await mockApi(page);
  await page.route('**/history-probe', (route) => route.fulfill({ contentType: 'text/html', body: '<title>History</title>' }));
  await page.goto('/');
  await fillAdmin(page);
  await page.goto('/history-probe');
  await page.goBack({ waitUntil: 'commit' });
  await expect(page.getByRole('heading', { name: headings.admin })).toBeVisible();
  await expect(page.getByLabel('Пароль', { exact: true })).toHaveValue('');
  expect(calls.status).toBe(2);
  expect(calls.posts).toHaveLength(0);
});

test('password toggle fits inside its input and retains keyboard focus', async ({ page }) => {
  await mockApi(page);
  await page.goto('/');
  const password = page.getByLabel('Пароль', { exact: true });
  const toggle = page.getByRole('button', { name: 'Показать пароль', exact: true });
  const inputRect = await password.boundingBox();
  const toggleRect = await toggle.boundingBox();
  expect(toggleRect.x).toBeGreaterThan(inputRect.x);
  expect(toggleRect.x + toggleRect.width).toBeLessThanOrEqual(inputRect.x + inputRect.width);
  expect(toggleRect.y).toBeGreaterThanOrEqual(inputRect.y);
  expect(toggleRect.y + toggleRect.height).toBeLessThanOrEqual(inputRect.y + inputRect.height);
  await expect(password).toHaveCSS('padding-inline-end', '48px');
  await password.focus();
  await page.keyboard.press('Tab');
  await expect(page.getByRole('button', { name: 'Показать пароль', exact: true })).toBeFocused();
  await expect(page.getByRole('button', { name: 'Показать пароль', exact: true })).toHaveCSS('outline-width', '3px');
  await page.keyboard.press('Space');
  await expect(password).toHaveAttribute('type', 'text');
  await expect(page.getByRole('button', { name: 'Скрыть пароль', exact: true })).toBeFocused();
  await page.keyboard.press('Space');
  await expect(password).toHaveAttribute('type', 'password');
});

test('status, options and submission waits are shown in the work area', async ({ page }) => {
  const status = Promise.withResolvers();
  const optionsReady = Promise.withResolvers();
  const post = Promise.withResolvers();
  await mockApi(page, {
    onStatus: async (route) => { await status.promise; await route.fulfill({ json: { completed: false } }); },
    onOptions: async (route) => { await optionsReady.promise; await route.fulfill({ json: options }); },
    onPost: async (route) => { await post.promise; await route.fulfill({ json: { completed: true } }); },
  });
  const work = page.getByRole('main');
  try {
    await page.goto('/');
    await expect(work.getByRole('status')).toContainText('Проверяем состояние системы');
    status.resolve();
    await expect(work.getByRole('status')).toContainText('Загружаем справочники');
    optionsReady.resolve();
    await fillAdmin(page);
    await next(page);
    await fillCompany(page);
    await finish(page).click();
    await expect(work.getByRole('status')).toContainText('Сохраняем настройки');
    await expect(finish(page)).toBeDisabled();
    post.resolve();
    await expect(work.getByRole('heading', { name: 'Настройка завершена' })).toBeVisible();
  } finally {
    status.resolve();
    optionsReady.resolve();
    post.resolve();
  }
});
