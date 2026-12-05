import { expect, test } from '@playwright/test';
import { join } from 'node:path';

const login = 'test.admin';
const password = ' frontend fixture e\u0301 ';
const csrfToken = 'A'.repeat(43);
const fixtureExpiry = new Date(Date.now() + 60 * 60_000).toISOString();
const session = () => ({
  user: { id: '10000000-0000-4000-8000-000000000001', login, lastName: 'Тестовый', firstName: 'администратор', middleName: null },
  csrfToken, expiresAt: fixtureExpiry,
});
const reject = (route, status, code, headers) => route.fulfill({ status, headers, json: { error: { code } } });
const unauthorized = (route) => reject(route, 401, 'session_required');
const title = (page, name = 'Вход в CRM') => page.getByRole('heading', { name, exact: true });
const showAuthorized = async (page) => {
  await expect(page.locator('.workspace-name')).toHaveText('администратор Тестовый');
  await expect(page.getByRole('link', { name: 'Пользователи' })).toBeVisible();
  await expect(page.getByText('Нет пользователей', { exact: true })).toBeVisible();
};
const submit = (page) => page.getByRole('button', { name: 'Войти', exact: true });
const passwordField = (page) => page.getByLabel('Пароль', { exact: true });

async function mock(page, handlers = {}) {
  const calls = [];
  await page.route('**/api/v1/**', async (route) => {
    const action = new URL(route.request().url()).pathname.split('/').at(-1);
    if (action === 'users') return route.fulfill({ json: { items: [], pageSize: 25, nextCursor: null, timeZone: 'UTC' } });
    if (action === 'avatar') return reject(route, 404, 'avatar_not_found');
    calls.push(action);
    if (handlers[action]) return handlers[action](route);
    if (action === 'status') return route.fulfill({ json: { completed: true } });
    if (action === 'session') return unauthorized(route);
    return route.abort();
  });
  return calls;
}

async function fill(page) {
  await page.getByLabel('Логин').fill(login);
  await passwordField(page).fill(password);
}

async function screenshot(page, filename) {
  const directory = process.env.CRM_AUTH_SCREENSHOTS_DIR;
  if (directory && test.info().project.name === 'chromium') {
    await page.screenshot({ path: join(directory, filename), animations: 'disabled', caret: 'hide' });
  }
}

test('initial check and login layout at desktop and mobile widths', async ({ page }) => {
  let release;
  const gate = new Promise(resolve => { release = resolve; });
  await mock(page, { status: async route => {
    await gate;
    await route.fulfill({ json: { completed: true } });
  } });
  await page.setViewportSize({ width: 1280, height: 800 });
  try {
    await page.goto('/');
    await expect(title(page, 'Проверяем состояние системы')).toBeVisible();
    await expect(submit(page)).toHaveCount(0);
    await screenshot(page, '02-checking-system.png');
  } finally {
    release();
  }
  await expect(title(page)).toBeVisible();
  const panel = page.locator('.auth-panel');
  expect(await panel.boundingBox()).toEqual({ x: 420, y: 206, width: 440, height: 448 });
  await screenshot(page, '01-login.png');
  await page.setViewportSize({ width: 390, height: 844 });
  expect(await panel.boundingBox()).toMatchObject({ width: 358 });
  expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBe(390);
  await page.keyboard.press('Tab');
  await expect(page.getByLabel('Логин')).toBeFocused();
  await page.keyboard.press('Tab');
  await expect(passwordField(page)).toBeFocused();
  await page.keyboard.press('Tab');
  await expect(page.getByRole('button', { name: 'Показать пароль' })).toBeFocused();
  await page.keyboard.press('Enter');
  await expect(passwordField(page)).toHaveAttribute('type', 'text');
  await page.keyboard.press('Tab');
  await expect(submit(page)).toBeFocused();
});

test('validation, pending, rejected credentials and Retry-After', async ({ page }) => {
  let release;
  const gate = new Promise(resolve => { release = resolve; });
  let attempts = 0;
  const calls = await mock(page, { login: async route => {
    attempts += 1;
    if (attempts === 1) {
      expect(route.request().headers()['x-crm-auth']).toBe('1');
      expect(route.request().postDataJSON()).toEqual({ login, password: password.normalize('NFC') });
      await gate;
      return reject(route, 401, 'invalid_credentials');
    }
    return reject(route, 429, 'rate_limited', { 'retry-after': '154' });
  } });
  await page.clock.install();
  await page.setViewportSize({ width: 1280, height: 800 });
  await page.goto('/');
  await submit(page).click();
  await expect(page.getByLabel('Логин')).toBeFocused();
  await expect(passwordField(page)).toHaveAttribute('aria-invalid', 'true');
  await screenshot(page, '04-validation-error.png');
  await fill(page);
  try {
    await submit(page).click();
    const pendingSubmit = page.getByRole('button', { name: 'Выполняется вход…' });
    await expect(pendingSubmit).toBeDisabled();
    await expect(passwordField(page)).toBeDisabled();
    await expect(page.getByRole('button', { name: 'Показать пароль' })).toBeDisabled();
    await expect(passwordField(page)).toHaveAttribute('type', 'password');
    await expect(passwordField(page)).toHaveValue(password);
    await screenshot(page, '03-submitting.png');
  } finally {
    release();
  }
  await expect(page.getByRole('alert')).toContainText('Неверный логин или пароль.');
  await expect(passwordField(page)).toHaveValue('');
  await expect(page.getByLabel('Логин')).toHaveValue(login);
  await screenshot(page, '05-invalid-credentials.png');
  await fill(page);
  await submit(page).evaluate(button => { button.click(); button.click(); });
  await expect(page.getByRole('status')).toContainText(/02:3[34]/);
  await expect(submit(page)).toBeDisabled();
  await screenshot(page, '06-rate-limited.png');
  await page.clock.fastForward(155_000);
  await expect(submit(page)).toBeEnabled();
  expect(calls.filter(action => action === 'login')).toHaveLength(2);
});

test('unavailable session can be retried through GET only', async ({ page }) => {
  let available = false;
  const calls = await mock(page, { session: route => available ? unauthorized(route)
    : reject(route, 503, 'auth_unavailable') });
  await page.setViewportSize({ width: 1280, height: 800 });
  await page.goto('/');
  await expect(title(page, 'CRM временно недоступна')).toBeVisible();
  await screenshot(page, '07-unavailable.png');
  available = true;
  await page.getByRole('button', { name: 'Повторить проверку' }).click();
  await expect(title(page)).toBeVisible();
  expect(calls).toEqual(['status', 'session', 'status', 'session']);
});

test('confirmed login, session reload and logout retain only the coordination marker', async ({ page }) => {
  await page.addInitScript(() => {
    window.coordinationMessages = [];
    const post = BroadcastChannel.prototype.postMessage;
    BroadcastChannel.prototype.postMessage = function (data) {
      if (this.name === 'crm-auth-session') window.coordinationMessages.push(data);
      return post.call(this, data);
    };
  });
  let authorized = false;
  const calls = await mock(page, {
    session: route => authorized ? route.fulfill({ json: session() }) : unauthorized(route),
    login: route => {
      authorized = true;
      return route.fulfill({ json: session() });
    },
    logout: route => {
      expect(route.request().headers()['x-crm-csrf']).toBe(csrfToken);
      authorized = false;
      return route.fulfill({ status: 204, contentType: 'application/json' });
    },
  });
  await page.setViewportSize({ width: 1280, height: 800 });
  await page.goto('/');
  await fill(page);
  await submit(page).click();
  await showAuthorized(page);
  expect(await page.evaluate(() => window.coordinationMessages)).toEqual(['changed']);
  await screenshot(page, '09-authorized.png');
  await page.reload();
  await showAuthorized(page);
  await page.getByRole('button', { name: 'Выйти' }).click();
  await expect(title(page)).toBeVisible();
  expect(await page.evaluate(() => window.coordinationMessages)).toEqual(['changed']);
  expect(calls).toEqual(['status', 'session', 'login', 'session', 'session', 'session',
    'status', 'session', 'session', 'session', 'session', 'logout', 'session']);
  const storage = await page.evaluate(async () => {
    const database = await new Promise((resolve, reject) => {
      const open = indexedDB.open('crm-session-coordination');
      open.onsuccess = () => resolve(open.result);
      open.onerror = () => reject(open.error);
    });
    try {
      const transaction = database.transaction('coordination');
      const store = transaction.objectStore('coordination');
      const values = store.getAll();
      const keys = store.getAllKeys();
      await new Promise((resolve, reject) => {
        transaction.oncomplete = resolve;
        transaction.onabort = reject;
      });
      return {
        local: localStorage.length, session: sessionStorage.length,
        databases: typeof indexedDB.databases === 'function' ? (await indexedDB.databases()).map(x => x.name) : null,
        stores: [...database.objectStoreNames], values: values.result, keys: keys.result,
        url: location.search + location.hash,
      };
    } finally { database.close(); }
  });
  expect(storage).toEqual({ local: 0, session: 0,
    databases: storage.databases === null ? null : ['crm-session-coordination'],
    stores: ['coordination'], values: [{ generation: expect.stringMatching(/^[a-f0-9-]{36}$/), state: 'stable' }],
    keys: ['session'], url: '',
  });
});

test('unknown POST results reconcile without repeating writes; bfcache rechecks the session', async ({ page }) => {
  let authorized = false;
  const calls = await mock(page, {
    session: route => authorized ? route.fulfill({ json: session() }) : unauthorized(route),
    login: route => {
      authorized = true;
      return reject(route, 503, 'auth_outcome_unknown');
    },
    logout: route => reject(route, 503, 'auth_outcome_unknown'),
  });
  await page.goto('/');
  await fill(page);
  await submit(page).click();
  await showAuthorized(page);
  await page.getByRole('button', { name: 'Выйти' }).click();
  await expect(page.getByText(/Сессия по-прежнему действует/)).toBeVisible();
  await showAuthorized(page);
  expect(calls).toEqual(['status', 'session', 'login', 'session', 'session', 'session', 'session',
    'logout', 'session', 'session', 'session']);
  authorized = false;
  await page.evaluate(() => window.dispatchEvent(new PageTransitionEvent('pagehide', { persisted: true })));
  await expect(page.locator('.workspace-account')).toHaveCount(0);
  await page.evaluate(() => window.dispatchEvent(new PageTransitionEvent('pageshow', { persisted: true })));
  await expect(title(page)).toBeVisible();
  expect(calls.slice(-2)).toEqual(['status', 'session']);
});

for (const response of ['partial JSON', 'invalid session DTO']) {
  test(`DEC-113 confirms the actual session after final headers and ${response}`, async ({ page }) => {
    const calls = await mock(page, { login: route => response === 'partial JSON'
      ? route.fulfill({ contentType: 'application/json', body: '{"user":' })
      : route.fulfill({ json: { ...session(), csrfToken: 'invalid' } }) });
    await page.goto('/');
    await fill(page);
    await submit(page).click();
    await expect(page.getByRole('status')).toContainText('Не удалось подтвердить вход. Войдите повторно.');
    await expect(passwordField(page)).toHaveValue('');
    await expect(page.locator('.workspace-account')).toHaveCount(0);
    expect(calls).toEqual(['status', 'session', 'login', 'session']);
  });
}

test('DEC-113 keeps pending when the session check after final headers fails', async ({ page }) => {
  let loginSent = false;
  const calls = await mock(page, {
    session: route => loginSent ? reject(route, 503, 'auth_unavailable') : unauthorized(route),
    login: route => {
      loginSent = true;
      return route.fulfill({ json: session() });
    },
  });
  await page.goto('/');
  await fill(page);
  await submit(page).click();
  await expect(title(page, 'Состояние сессии не подтверждено')).toBeVisible();
  await page.reload();
  await expect(title(page, 'Состояние сессии не подтверждено')).toBeVisible();
  expect(calls).toEqual(['status', 'session', 'login', 'session', 'status']);
});

for (const failure of ['failed stable write', 'cancelled operation']) {
  test(`DEC-113 keeps pending on ${failure} before committing stable`, async ({ page }) => {
    await page.addInitScript(failure => {
      const put = IDBObjectStore.prototype.put;
      IDBObjectStore.prototype.put = function (value, key) {
        const request = put.call(this, value, key);
        if (this.name === 'coordination' && value.state === 'stable') {
          if (failure === 'failed stable write') this.transaction.abort();
          else {
            window.dispatchEvent(new PageTransitionEvent('pagehide', { persisted: true }));
            window.dispatchEvent(new PageTransitionEvent('pageshow', { persisted: true }));
          }
        }
        return request;
      };
    }, failure);
    let authorized = false;
    const calls = await mock(page, {
      session: route => authorized ? route.fulfill({ json: session() }) : unauthorized(route),
      login: route => {
        authorized = true;
        return route.fulfill({ json: session() });
      },
    });
    await page.goto('/');
    await fill(page);
    await submit(page).click();
    await expect(title(page, 'Состояние сессии не подтверждено')).toBeVisible();
    await page.reload();
    await expect(title(page, 'Состояние сессии не подтверждено')).toBeVisible();
    expect(calls.filter(action => action !== 'status')).toEqual(['session', 'login', 'session']);
  });
}

test('late login response after pagehide cannot restore the session UI', async ({ page }) => {
  const { promise, resolve } = Promise.withResolvers();
  const calls = await mock(page, { login: async route => {
    await promise;
    await route.fulfill({ json: session() }).catch(() => {});
  } });
  await page.goto('/');
  await fill(page);
  try {
    await submit(page).click();
    await expect.poll(() => calls.filter(action => action === 'login').length).toBe(1);
    await page.evaluate(() => {
      window.dispatchEvent(new PageTransitionEvent('pagehide', { persisted: true }));
      window.dispatchEvent(new PageTransitionEvent('pageshow', { persisted: true }));
    });
    await expect(title(page, 'Состояние сессии не подтверждено')).toBeVisible();
  } finally {
    resolve();
  }
  await expect(page.getByLabel('Логин')).toHaveCount(0);
  await expect(passwordField(page)).toHaveCount(0);
  await expect(page.locator('.workspace-account')).toHaveCount(0);
  expect(calls).toEqual(['status', 'session', 'login', 'status']);
});

test('busy response without a usable Retry-After has no invented countdown', async ({ page }) => {
  const calls = await mock(page, { login: route => reject(route, 429, 'auth_busy', { 'retry-after': 'invalid' }) });
  await page.goto('/');
  await fill(page);
  await submit(page).click();
  await expect(page.getByRole('status')).toContainText('Система занята.');
  await expect(page.getByRole('status')).toContainText('Повторите попытку позже.');
  await expect(submit(page)).toBeEnabled();
  await expect(passwordField(page)).toHaveValue('');
  expect(calls).toEqual(['status', 'session', 'login', 'session']);
});

test('expiry hides protected data and reads the server session without extending it', async ({ page }) => {
  await page.clock.install();
  const expiresAt = new Date(await page.evaluate(() => Date.now() + 30_000)).toISOString();
  let expired = false;
  const calls = await mock(page, { session: route => expired ? unauthorized(route)
    : route.fulfill({ json: { ...session(), expiresAt } }) });
  await page.goto('/');
  await showAuthorized(page);
  expired = true;
  await page.clock.fastForward(31_000);
  await expect(title(page)).toBeVisible();
  await expect(page.getByRole('status')).toContainText('Войдите в систему повторно.');
  await expect(page.locator('.workspace-account')).toHaveCount(0);
  expect(calls).toEqual(['status', 'session', 'session', 'session', 'session']);
});
