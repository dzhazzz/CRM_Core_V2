import { expect, test } from '@playwright/test';

const prefix = '/api/v1/initial-setup';
const options = { languages: ['ru'], currencies: ['RUB', 'EUR'], timeZones: ['UTC', 'Europe/Moscow'] };
const password = ' browser fixture é ';
const headings = { admin: 'Администратор', company: 'Компания' };

async function mockApi(page, { onPost, onStatus } = {}) {
  const calls = { status: 0, options: 0, posts: [] };
  await page.route(`**${prefix}/**`, async (route) => {
    const request = route.request();
    switch (new URL(request.url()).pathname) {
      case `${prefix}/status`:
        ++calls.status;
        return onStatus ? onStatus(route, calls) : route.fulfill({ json: { completed: false } });
      case `${prefix}/options`:
        ++calls.options;
        return route.fulfill({ json: options });
      case `${prefix}/complete`:
        calls.posts.push({ body: request.postDataJSON(), headers: request.headers() });
        return onPost ? onPost(route, calls) : route.fulfill({ json: { completed: true } });
      default: return route.abort();
    }
  });
  return calls;
}

async function fillAdmin(page) {
  await page.getByLabel('Логин').fill('first.admin');
  await page.getByLabel('Отображаемое имя').fill('  Пример  ');
  await page.getByLabel('Пароль', { exact: true }).fill(password);
  await page.getByLabel('Подтверждение пароля', { exact: true }).fill(password.replace('é', 'e\u0301'));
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
    expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(viewport.width);
    await fillAdmin(page);
    await next(page);
    expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(viewport.width);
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
  await expect(page.getByLabel('Подтверждение пароля', { exact: true })).toHaveAttribute('autocomplete', 'new-password');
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
  await expect(credential).toHaveValue(password);
  await next(page);
  await expect(page.getByLabel('Название компании')).toHaveValue('  Пример CRM  ');
  await finish(page).evaluate((button) => {
    button.click();
    button.click();
  });
  await expect(page.getByRole('heading', { name: 'Настройка завершена' })).toBeVisible();
  await expect(page.getByText('Вход в систему пока недоступен.')).toBeVisible();
  await expect(credential).toHaveCount(0);
  expect(calls.posts).toHaveLength(1);
  expect(calls.posts[0].body).toEqual({
    login: 'first.admin', displayName: 'Пример', password, companyName: 'Пример CRM',
    language: 'ru', baseCurrency: 'RUB', timeZone: 'UTC',
  });
  expect(calls.posts[0].headers['x-crm-setup']).toBe('1');
  expect(calls.posts[0].headers['content-type']).toBe('application/json');
  expect(await page.evaluate(() => [localStorage.length, sessionStorage.length])).toEqual([0, 0]);
  expect(await context.cookies()).toEqual([]);
});

test('409 closes the wizard and reopening an already configured CRM never loads options', async ({ page }) => {
  const calls = await mockApi(page, {
    onPost: (route) => error(route, 409, 'setup_completed'),
    onStatus: (route, calls) => route.fulfill({ json: { completed: calls.status > 1 } }),
  });
  await readyToPost(page);
  await finish(page).click();
  await expect(page.getByRole('heading', { name: 'CRM уже настроена' })).toBeVisible();
  await page.reload();
  await expect(page.getByRole('heading', { name: 'CRM уже настроена' })).toBeVisible();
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
  await expect(page.getByText('Проверьте формат логина.')).toBeVisible();
  await expect(page.getByText('internal-db-field')).toHaveCount(0);
});

test('429 and a definite 503 show errors without automatically sending another request', async ({ page }) => {
  const calls = await mockApi(page, { onPost: (route, calls) => calls.posts.length === 1
    ? error(route, 429, 'setup_busy') : error(route, 503, 'database_unavailable') });
  await readyToPost(page);
  await finish(page).click();
  await expect(page.getByRole('alert')).toContainText('другая попытка');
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
    await page.getByRole('button', { name: 'Вернуться к форме' }).click();
    await expect(page.getByLabel('Пароль', { exact: true })).toBeFocused();
    await expect(page.getByLabel('Пароль', { exact: true })).toHaveValue('');
    await expect(page.getByLabel('Подтверждение пароля', { exact: true })).toHaveValue('');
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
  await expect(page.getByRole('heading', { name: 'Настройка недоступна' })).toBeVisible();
  await expect(page.getByLabel('Логин')).toHaveCount(0);
  expect(calls.options).toBe(0);
  await page.getByRole('button', { name: 'Проверить снова' }).click();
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
  await expect(page.getByLabel('Подтверждение пароля', { exact: true })).toHaveValue('');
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
  await expect(page.getByLabel('Подтверждение пароля', { exact: true })).toHaveValue('');
  expect(calls.status).toBe(2);
  expect(calls.posts).toHaveLength(0);
});
