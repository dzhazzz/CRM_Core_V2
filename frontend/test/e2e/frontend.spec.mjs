import { expect, test } from '@playwright/test';
import { join } from 'node:path';

const prefix = '/api/v1/initial-setup';
const options = { languages: ['ru'], currencies: ['RUB', 'EUR'], timeZones: ['UTC', 'Europe/Moscow'] };
const password = ' browser fixture é ';
const headings = { admin: 'Администратор', company: 'Компания' };

async function mockApi(page, { onPost, onStatus, onOptions } = {}) {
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
      expect(footer.y + footer.height).toBeLessThan(viewport.height);
      expect(await page.evaluate(() => document.documentElement.scrollHeight)).toBeLessThanOrEqual(viewport.height);
      await expect(actions).toHaveCSS('border-top-width', '1px');
      await expect(actions.getByRole('button', { name: 'Далее' })).toHaveCSS('height', '48px');
      await expect(actions.getByRole('button', { name: 'Далее' })).toHaveCSS('border-top-left-radius', '8px');
      for (const control of await work.locator('input, .password-field button').all()) {
        await expect(control).toHaveCSS('height', '40px');
        await expect(control).toHaveCSS('border-top-left-radius', '8px');
      }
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
    login: 'first.admin', displayName: 'Пример', password, companyName: 'Пример CRM',
    language: 'ru', baseCurrency: 'RUB', timeZone: 'UTC',
  });
  expect(calls.posts[0].headers['x-crm-setup']).toBe('1');
  expect(calls.posts[0].headers['content-type']).toBe('application/json');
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

test('password toggles fit inside their inputs, retain keyboard focus and work independently', async ({ page }) => {
  await mockApi(page);
  await page.goto('/');
  const password = page.getByLabel('Пароль', { exact: true });
  const confirmation = page.getByLabel('Подтверждение пароля', { exact: true });
  for (const [field, name] of [[password, 'Показать пароль'], [confirmation, 'Показать подтверждение пароля']]) {
    const toggle = page.getByRole('button', { name, exact: true });
    const inputRect = await field.boundingBox();
    const toggleRect = await toggle.boundingBox();
    expect(toggleRect.x).toBeGreaterThan(inputRect.x);
    expect(toggleRect.x + toggleRect.width).toBeLessThanOrEqual(inputRect.x + inputRect.width);
    expect(toggleRect.y).toBeGreaterThanOrEqual(inputRect.y);
    expect(toggleRect.y + toggleRect.height).toBeLessThanOrEqual(inputRect.y + inputRect.height);
    await expect(field).toHaveCSS('padding-inline-end', '48px');
  }
  await password.focus();
  await page.keyboard.press('Tab');
  await expect(page.getByRole('button', { name: 'Показать пароль', exact: true })).toBeFocused();
  await expect(page.getByRole('button', { name: 'Показать пароль', exact: true })).toHaveCSS('outline-width', '3px');
  await page.keyboard.press('Space');
  await expect(password).toHaveAttribute('type', 'text');
  await expect(confirmation).toHaveAttribute('type', 'password');
  await expect(page.getByRole('button', { name: 'Скрыть пароль', exact: true })).toBeFocused();
  await page.getByRole('button', { name: 'Показать подтверждение пароля', exact: true }).click();
  await expect(confirmation).toHaveAttribute('type', 'text');
  await page.getByRole('button', { name: 'Скрыть пароль', exact: true }).click();
  await expect(password).toHaveAttribute('type', 'password');
  await expect(confirmation).toHaveAttribute('type', 'text');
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
