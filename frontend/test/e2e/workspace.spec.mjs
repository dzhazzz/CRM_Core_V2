import { expect, test } from '@playwright/test';
import { join } from 'node:path';

const user = {
  id: 'a0000000-0000-4000-8000-000000000001', login: 'test.admin',
  firstName: 'Елена', lastName: 'Морозова', middleName: null,
};
const session = () => ({
  user, csrfToken: 'A'.repeat(43), expiresAt: new Date(Date.now() + 60 * 60_000).toISOString(),
});
const firstPage = {
  items: [{
    ...user, email: 'e.morozova@example.test', position: null, phone: null, telegram: null,
    whatsapp: null, max: null, status: 'active', createdAt: '2026-11-27T10:24:00.000Z',
    lastLoginAt: null, hasAvatar: true,
  }],
  pageSize: 25, nextCursor: 'opaque.cursor', timeZone: 'Europe/Moscow',
};
const photo = Buffer.from('UklGRnABAABXRUJQVlA4IGQBAAAQCQCdASowADAAPm00lUgkIqIhI4oAgA2JQBihd7+wEffHIYEIBq/Xp/7HJoiTwmUFcHq8cstVZgenjNjUAnjB5vaIr7vdU9qdrYb0leffIwAA/v6rDzdDJR2zkGxepM/v2Tn6f7AHc4gXqjg78DU6EMvX7xdBUInSxkjMguuJB3vbZJ6i8ipjIsFDV2/YxxqgR4zh2josc0obUR9pPgUkLCd956LpNxPqNSTvLBfRlEBdMBdOtH+QM2pVaO4hND+P6Dpccr/bGTjZPsXM2+5huVR9pdYxt2NVUCuwVgdvWZqE8SSCxCsspIvM7fNWG7tSn+6a85yCM5MUrz6r5x7P5ib+DpJZe1C5RZ/WIzr33MeJTGFcfmQ/T66xU9rwoRF9/24r7rU/X32Q4Zxt6X2Ekfex3QHBwYuUwlSBBUA5ja+0EdqsZtCupxT5v6zxFagyK7cgG/uhRHjEszczqyx9JQAAAA==', 'base64');
const reject = (route, status, code) => route.fulfill({ status, json: { error: { code } } });
const nav = (page) => page.getByRole('link', { name: 'Пользователи' });
const heading = (page, name) => page.getByRole('heading', { name, exact: true });
const entityNav = page => page.getByRole('link', { name: 'Конструктор сущностей', exact: true });
const entitiesPage = name => ({ page: 1, pageSize: 25, total: 1, items: [{
  id: 'b0000000-0000-4000-8000-000000000001', name, code: 'test_entity',
}] });

async function mock(page, { list, avatar, entities, logOut, verifySession } = {}) {
  const calls = { list: 0, avatar: 0, logout: 0, session: 0 };
  const active = session();
  let authorized = true;
  await page.route('**/api/v1/**', async route => {
    const { pathname, search } = new URL(route.request().url());
    switch (pathname) {
      case '/api/v1/initial-setup/status':
        return route.fulfill({ json: { completed: true } });
      case '/api/v1/auth/session':
        ++calls.session;
        if (!authorized) return reject(route, 401, 'session_required');
        return verifySession && calls.session > 1 ? verifySession(route) : route.fulfill({ json: active });
      case '/api/v1/users':
        ++calls.list;
        expect(route.request().method()).toBe('GET');
        expect(search).toBe('');
        return list ? list(route, calls) : route.fulfill({ json: firstPage });
      case '/api/v1/users/' + user.id:
        return route.fulfill({ json: firstPage.items[0] });
      case '/api/v1/users/' + user.id + '/avatar':
        ++calls.avatar;
        expect(route.request().method()).toBe('GET');
        return avatar ? avatar(route) : reject(route, 404, 'avatar_not_found');
      case '/api/v1/entities':
        return entities ? entities(route) : route.abort();
      case '/api/v1/auth/logout':
        ++calls.logout;
        expect(route.request().method()).toBe('POST');
        expect(route.request().headers()['x-crm-csrf']).toBe(active.csrfToken);
        if (logOut) return logOut(route);
        authorized = false;
        return route.fulfill({ status: 204 });
      default:
        return route.abort();
    }
  });
  return calls;
}

async function expectUsersAndOwnProfile(page) {
  await expect(page.getByRole('button', { name: 'Открыть профиль: Морозова Елена' })).toBeVisible();
  await expect(page.locator('.workspace-avatar img')).toBeVisible();
  await page.getByRole('button', { name: 'Открыть свой профиль' }).click();
  const profile = page.getByRole('dialog');
  await expect(profile.getByRole('heading', { name: 'Елена Морозова' })).toBeVisible();
  await profile.getByLabel('Закрыть', { exact: true }).click();
  await expect(profile).toHaveCount(0);
}

test('entity probe can wait while Users, the avatar and the own profile are usable', async ({ page }) => {
  const started = Promise.withResolvers();
  const release = Promise.withResolvers();
  let entityReads = 0;
  const calls = await mock(page, {
    avatar: route => route.fulfill({ contentType: 'image/webp', body: photo }),
    entities: async route => {
      entityReads++;
      started.resolve();
      await release.promise;
      return route.fulfill({ json: entitiesPage('Доступная сущность') });
    },
  });
  await page.setViewportSize({ width: 1280, height: 800 });
  try {
    await page.goto('/');
    await started.promise;
    await expectUsersAndOwnProfile(page);
    await expect(entityNav(page)).toHaveCount(0);
  } finally { release.resolve(); }

  await entityNav(page).click();
  await expect(page.getByRole('button', { name: 'Доступная сущность' })).toBeVisible();
  expect(calls.list).toBe(1);
  expect(entityReads).toBe(1);
});

test('entity probe failure leaves Users and the own profile usable and exposes only retry', async ({ page }) => {
  let unavailable = true;
  const calls = await mock(page, {
    avatar: route => route.fulfill({ contentType: 'image/webp', body: photo }),
    entities: route => unavailable ? reject(route, 503, 'permission_unavailable')
      : route.fulfill({ json: entitiesPage('Доступная сущность') }),
  });
  await page.setViewportSize({ width: 1280, height: 800 });
  await page.goto('/');
  await expectUsersAndOwnProfile(page);

  await entityNav(page).click();
  await expect(page.getByRole('alert')).toContainText('Не удалось загрузить список сущностей');
  await expect(page.getByRole('table', { name: 'Сущности' })).toHaveCount(0);
  await expect(page.getByRole('button', { name: 'Создать сущность' })).toHaveCount(0);
  unavailable = false;
  await page.getByRole('button', { name: 'Повторить' }).click();
  await expect(page.getByRole('button', { name: 'Доступная сущность' })).toBeVisible();
  expect(calls.list).toBe(1);
});

test('authorized shell shows the first page once, the current avatar and profile actions', async ({ page }) => {
  const calls = await mock(page, { avatar: route => route.fulfill({ contentType: 'image/webp', body: photo }) });
  await page.setViewportSize({ width: 1280, height: 800 });
  await page.goto('/');
  await expect(heading(page, 'Пользователи')).toBeVisible();
  await expect(nav(page)).toHaveAttribute('aria-current', 'page');
  await expect(page.getByText('Елена Морозова', { exact: true })).toBeVisible();
  await expect(page.getByRole('button', { name: 'Открыть свой профиль' })).toBeEnabled();
  await expect(page.getByRole('button', { name: 'Мой профиль' })).toBeEnabled();
  await expect(page.getByRole('button', { name: 'Создать' })).toBeEnabled();
  await expect(page.getByRole('button', { name: 'Открыть профиль: Морозова Елена' })).toBeVisible();
  await expect.poll(() => page.locator('.workspace-avatar img').evaluate(img => img.naturalWidth)).toBe(48);

  const top = page.locator('.workspace-top');
  expect(await top.boundingBox()).toEqual({ x: 0, y: 0, width: 1280, height: 48 });
  expect(await page.locator('.workspace-context').boundingBox()).toMatchObject({ x: 12, y: 60, width: 224 });
  expect(await page.getByRole('main').boundingBox()).toMatchObject({ x: 248, y: 60, width: 1020 });
  const dir = process.env.CRM_WORKSPACE_SCREENSHOTS_DIR;
  if (dir && test.info().project.name === 'chromium') {
    await page.mouse.click(100, 25);
    await page.screenshot({ path: join(dir, 'workspace-1280x800.png'), animations: 'disabled' });
  }

  await page.setViewportSize({ width: 390, height: 844 });
  expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBe(390);
  const mobileNav = await nav(page).boundingBox();
  const mobileMain = await page.getByRole('main').boundingBox();
  expect(mobileNav.height).toBeGreaterThanOrEqual(44);
  expect(mobileNav.y + mobileNav.height).toBeLessThan(mobileMain.y);
  const logout = page.getByRole('button', { name: 'Выйти' });
  expect((await logout.boundingBox()).height).toBeGreaterThanOrEqual(44);
  if (dir && test.info().project.name === 'chromium') {
    await page.screenshot({ path: join(dir, 'workspace-390x844.png'), animations: 'disabled' });
  }

  await logout.focus();
  await page.keyboard.press('Tab');
  await expect(nav(page)).toBeFocused();
  expect(await nav(page).evaluate(link => [getComputedStyle(link).outlineWidth,
    getComputedStyle(link).outlineOffset])).toEqual(['3px', '3px']);
  await page.keyboard.press('Enter');
  await expect(page).toHaveURL(/#users$/);
  await expect(page.getByRole('button', { name: 'Открыть профиль: Морозова Елена' })).toBeVisible();
  expect(calls.list).toBe(1);
  expect(calls.avatar).toBe(1);
});

test('403 from Users hides navigation and explicit section access explains the refusal', async ({ page }) => {
  const calls = await mock(page, { list: route => reject(route, 403, 'permission_denied') });
  await page.goto('/');
  await expect(heading(page, 'Рабочая область')).toBeVisible();
  await expect(page.getByText('ЕМ', { exact: true })).toBeVisible();
  await page.evaluate(() => { location.hash = 'users'; });
  await expect(page.getByRole('alert')).toContainText('Нет доступа к разделу');
  await expect(nav(page)).toHaveCount(0);
  await expect(page.getByRole('button', { name: 'Повторить' })).toHaveCount(0);
  expect(calls.list).toBe(1);
});

for (const source of ['list', 'avatar']) {
  test('401 from ' + source + ' clears the workspace without repeating a request', async ({ page }) => {
    const release = Promise.withResolvers();
    const calls = await mock(page, {
      [source]: route => reject(route, 401, 'session_required'),
      entities: async route => { await release.promise; return route.abort(); },
    });
    try {
      await page.goto('/');
      await expect(heading(page, 'Вход в CRM')).toBeVisible();
      await expect(page.getByRole('status')).toContainText('Войдите в систему повторно.');
      await expect(page.locator('.workspace')).toHaveCount(0);
      expect(calls[source]).toBe(1);
      expect(calls.session).toBe(1);
    } finally { release.resolve(); }
  });
}

test('503 remains a recoverable list failure independent of the avatar', async ({ page }) => {
  const calls = await mock(page, {
    list: (route, state) => state.list === 1 ? reject(route, 503, 'users_unavailable')
      : route.fulfill({ json: firstPage }),
    avatar: route => reject(route, 503, 'avatar_storage_unavailable'),
  });
  await page.goto('/#users');
  await expect(page.getByRole('alert')).toHaveText('Не удалось загрузить пользователей.');
  await expect(nav(page)).toHaveCount(0);
  await expect(page.getByText('ЕМ', { exact: true })).toBeVisible();
  await page.getByRole('button', { name: 'Повторить' }).click();
  await expect(nav(page)).toBeVisible();
  await expect(heading(page, 'Пользователи')).toBeFocused();
  expect(calls.list).toBe(2);
  expect(calls.avatar).toBe(1);
});

test('a valid Users page stays hidden when its session cannot be confirmed', async ({ page }) => {
  const release = Promise.withResolvers();
  const calls = await mock(page, {
    verifySession: route => reject(route, 503, 'auth_unavailable'),
    entities: async route => { await release.promise; return route.abort(); },
  });
  try {
    await page.goto('/');
    await expect(heading(page, 'CRM временно недоступна')).toBeVisible();
    await expect(nav(page)).toHaveCount(0);
    await expect(page.locator('.workspace-name')).toHaveCount(0);
    expect(calls.list).toBe(1);
    expect(calls.session).toBe(2);
  } finally { release.resolve(); }
});

test('invalid success body cannot grant access', async ({ page }) => {
  await mock(page, { list: route => route.fulfill({ json: { ...firstPage, items: [{ id: user.id }] } }) });
  await page.goto('/');
  await expect(page.getByRole('alert')).toHaveText('Не удалось загрузить пользователей.');
  await expect(nav(page)).toHaveCount(0);
});

test('avatar with a valid content type but invalid image falls back to initials', async ({ page }) => {
  await page.addInitScript(() => {
    const revokeObjectURL = URL.revokeObjectURL;
    window.revokedAvatarUrls = [];
    URL.revokeObjectURL = url => {
      window.revokedAvatarUrls.push(url);
      revokeObjectURL.call(URL, url);
    };
  });
  await mock(page, { avatar: route => route.fulfill({ contentType: 'image/webp', body: 'not an image' }) });
  await page.goto('/');
  await expect.poll(() => page.evaluate(() => window.revokedAvatarUrls.length)).toBe(1);
  await expect(page.getByText('ЕМ', { exact: true })).toBeVisible();
  await expect(page.locator('.workspace-avatar img')).toHaveCount(0);
  await expect(nav(page)).toBeVisible();
});

test('logout discards pending workspace reads', async ({ page }) => {
  const gate = Promise.withResolvers();
  await mock(page, {
    list: async route => {
      await gate.promise;
      await route.fulfill({ json: firstPage }).catch(() => undefined);
    },
  });
  try {
    await page.goto('/');
    await expect(page.getByRole('status')).toContainText('Проверяем доступ');
    await page.getByRole('button', { name: 'Выйти' }).click();
    await expect(heading(page, 'Вход в CRM')).toBeVisible();
  } finally { gate.resolve(); }
  await expect(page.locator('.workspace')).toHaveCount(0);
});

const member = { ...user, id: 'a0000000-0000-4000-8000-000000000002', login: 'test.member',
  firstName: 'Анна', lastName: 'Иванова' };
const testPassword = 'temporary browser fixture';
const fixtureSession = (account, token, hasPhoto = account === user) => ({
  dto: { ...session(), user: account, csrfToken: token.repeat(43) },
  admin: account === user,
  hasPhoto,
});

async function sharedSessionApi(context, initial, beforeReply = async () => {}) {
  let current = initial;
  let generation = 0;
  const reads = [];
  const tokens = ['E', 'I', 'M', 'Q'];

  await context.route('**/api/v1/**', async route => {
    const path = new URL(route.request().url()).pathname;
    const client = route.request().frame().page();
    const snapshot = current;
    switch (path) {
      case '/api/v1/initial-setup/status':
        return route.fulfill({ json: { completed: true } });
      case '/api/v1/auth/login': {
        const { login } = route.request().postDataJSON();
        current = fixtureSession(login === member.login ? member : user, tokens[generation++], false);
        return route.fulfill({ json: current.dto });
      }
      case '/api/v1/auth/logout':
        if (!snapshot) return reject(route, 401, 'session_required');
        expect(route.request().headers()['x-crm-csrf']).toBe(snapshot.dto.csrfToken);
        current = null;
        return route.fulfill({ status: 204 });
      case '/api/v1/auth/session':
        await beforeReply('session', client, snapshot);
        return snapshot ? route.fulfill({ json: snapshot.dto }) : reject(route, 401, 'session_required');
      case '/api/v1/users':
        reads.push({ client, login: snapshot?.dto.user.login });
        const lateStatus = await beforeReply('list', client, snapshot);
        if (lateStatus === 401) return reject(route, 401, 'session_required');
        if (lateStatus === 403) return reject(route, 403, 'permission_denied');
        if (!snapshot) return reject(route, 401, 'session_required');
        return snapshot.admin ? route.fulfill({ json: firstPage }) : reject(route, 403, 'permission_denied');
      case '/api/v1/entities': {
        const reply = await beforeReply('entities', client, snapshot);
        return reply ? route.fulfill(reply) : route.abort();
      }
      default:
        if (!/^\/api\/v1\/users\/[a-f0-9-]+\/avatar$/.test(path)) return route.abort();
        await beforeReply('avatar', client, snapshot);
        if (!snapshot) return reject(route, 401, 'session_required');
        return snapshot.hasPhoto && path.includes(snapshot.dto.user.id)
          ? route.fulfill({ contentType: 'image/webp', body: photo })
          : reject(route, 404, 'avatar_not_found');
    }
  });
  return { reads, setSession: value => { current = value; } };
}

async function signInAs(page, account) {
  await page.getByLabel('Логин').fill(account.login);
  await page.getByLabel('Пароль', { exact: true }).fill(testPassword);
  await page.getByRole('button', { name: 'Войти', exact: true }).click();
}

test('entity probe rejects a delayed success when its final session check sees a different account', async ({ context, page }) => {
  const started = Promise.withResolvers();
  const release = Promise.withResolvers();
  const original = fixtureSession(user, 'A');
  const fixture = await sharedSessionApi(context, original, async (kind, client, snapshot) => {
    if (kind !== 'entities' || client !== page) return;
    if (snapshot !== original) return { status: 403, json: { error: { code: 'permission_denied' } } };
    started.resolve();
    await release.promise;
    return { json: entitiesPage('Данные прежней сессии') };
  });
  await page.addInitScript(() => {
    window.oldEntityAccessWasVisible = false;
    new MutationObserver(() => {
      if (document.querySelector('.workspace-context a[href="#entities"]')) window.oldEntityAccessWasVisible = true;
    }).observe(document, { subtree: true, childList: true });
  });
  await page.setViewportSize({ width: 1280, height: 800 });
  try {
    await page.goto('/#entities');
    await started.promise;
    await expect(nav(page)).toBeVisible();
    await expect(entityNav(page)).toHaveCount(0);
    fixture.setSession(fixtureSession(member, 'E'));
  } finally { release.resolve(); }
  await expect(page.locator('.workspace-name')).toHaveText('Анна Иванова');
  await expect(page.getByRole('alert')).toContainText('Нет доступа к конструктору');
  await expect(entityNav(page)).toHaveCount(0);
  expect(await page.evaluate(() => window.oldEntityAccessWasVisible)).toBe(false);
});

for (const status of [200, 401, 403]) {
  test('entity probe cancels a late ' + status + ' when another tab signs in', async ({ context, page }) => {
    const started = Promise.withResolvers();
    const release = Promise.withResolvers();
    const original = fixtureSession(user, 'A');
    const fixture = await sharedSessionApi(context, null, async (kind, client, snapshot) => {
      if (kind !== 'entities') return;
      if (client !== page || snapshot !== original) {
        return { status: 403, json: { error: { code: 'permission_denied' } } };
      }
      started.resolve();
      await release.promise;
      return status === 200 ? { json: entitiesPage('Данные прежней сессии') }
        : { status, json: { error: { code: status === 401 ? 'session_required' : 'permission_denied' } } };
    });
    await page.addInitScript(() => {
      const fetchResource = window.fetch;
      window.cancelledEntityProbe = false;
      window.fetch = (input, options) => {
        if (typeof input === 'string' && input.startsWith('/api/v1/entities?')) {
          options?.signal?.addEventListener('abort', () => { window.cancelledEntityProbe = true; }, { once: true });
        }
        return fetchResource(input, options);
      };
    });
    await page.setViewportSize({ width: 1280, height: 800 });
    const peer = await context.newPage();
    await peer.setViewportSize({ width: 1280, height: 800 });
    try {
      await peer.goto('/');
      await expect(heading(peer, 'Вход в CRM')).toBeVisible();
      fixture.setSession(original);
      await page.goto('/#entities');
      await started.promise;
      await expect(nav(page)).toBeVisible();
      await signInAs(peer, member);
      await expect.poll(() => peer.evaluate(async () => (await navigator.locks.query()).pending
        .some(lock => lock.name === 'crm-auth-session' && lock.mode === 'exclusive'))).toBe(true);
      await page.evaluate(() => window.dispatchEvent(new PageTransitionEvent('pagehide', { persisted: true })));
      await expect(peer.locator('.workspace-name')).toHaveText('Анна Иванова');
      await page.evaluate(() => window.dispatchEvent(new PageTransitionEvent('pageshow', { persisted: true })));
      await expect(page.locator('.workspace-name')).toHaveText('Анна Иванова');
      await expect(page.getByRole('alert')).toContainText('Нет доступа к конструктору');
      expect(await page.evaluate(() => window.cancelledEntityProbe)).toBe(true);
    } finally { release.resolve(); }
    await context.unrouteAll({ behavior: 'wait' });
    await expect(entityNav(page)).toHaveCount(0);
    await expect(page.getByText('Данные прежней сессии', { exact: true })).toHaveCount(0);
    await expect(page.locator('.workspace-name')).toHaveText('Анна Иванова');
  });
}

test('discards an administrative first page fetched after the initial session changed', async ({ context, page }) => {
  const started = Promise.withResolvers();
  const release = Promise.withResolvers();
  const fixture = await sharedSessionApi(context, fixtureSession(member, 'A'), async (kind, client, snapshot) => {
    if (kind === 'session' && client === page && snapshot?.dto.user === member) {
      started.resolve();
      await release.promise;
    }
  });
  await page.addInitScript(() => {
    window.oldWorkspaceIdentityWasVisible = false;
    new MutationObserver(() => {
      const currentName = document.querySelector('.workspace-name');
      if (currentName?.textContent === 'Анна Иванова') {
        window.oldWorkspaceIdentityWasVisible = true;
      }
    }).observe(document, { subtree: true, childList: true, characterData: true });
  });
  try {
    await page.goto('/');
    await started.promise;
    fixture.setSession(fixtureSession(user, 'E'));
  } finally { release.resolve(); }
  await expect(page.locator('.workspace-name')).toHaveText('Елена Морозова');
  await expect(nav(page)).toBeVisible();
  expect(await page.evaluate(() => window.oldWorkspaceIdentityWasVisible)).toBe(false);
  expect(fixture.reads.map(request => request.login)).toEqual([user.login, user.login]);
});

test('other-tab logout and subsequent sign-ins update both account and permissions', async ({ context, page }) => {
  const fixture = await sharedSessionApi(context, fixtureSession(user, 'A'));
  const peer = await context.newPage();
  await page.goto('/');
  await expect(nav(page)).toBeVisible();
  await peer.goto('/');
  await expect(nav(peer)).toBeVisible();

  await peer.getByRole('button', { name: 'Выйти' }).click();
  await expect(heading(page, 'Вход в CRM')).toBeVisible();
  await expect(page.locator('.workspace-name')).toHaveCount(0);
  await signInAs(peer, member);
  await expect(page.locator('.workspace-name')).toHaveText('Анна Иванова');
  await expect(page.getByText('АИ', { exact: true })).toBeVisible();
  await expect(nav(page)).toHaveCount(0);

  await peer.getByRole('button', { name: 'Выйти' }).click();
  await expect(heading(page, 'Вход в CRM')).toBeVisible();
  await signInAs(peer, user);
  await expect(page.locator('.workspace-name')).toHaveText('Елена Морозова');
  await expect(nav(page)).toBeVisible();
  expect(fixture.reads.filter(r => r.client === page).map(r => r.login)).toEqual([user.login, member.login, user.login]);
});

test('same account with a new session discards the old avatar and starts fresh', async ({ context, page }) => {
  const fixture = await sharedSessionApi(context, null);
  const peer = await context.newPage();
  await peer.goto('/');
  await expect(heading(peer, 'Вход в CRM')).toBeVisible();
  fixture.setSession(fixtureSession(user, 'A'));
  await page.goto('/');
  await expect(nav(page)).toBeVisible();
  await expect(page.locator('.workspace-avatar img')).toBeVisible();

  await signInAs(peer, user);

  await expect(page.getByText('ЕМ', { exact: true })).toBeVisible();
  await expect(page.locator('.workspace-avatar img')).toHaveCount(0);
  await expect(nav(page)).toBeVisible();
  expect(fixture.reads.filter(r => r.client === page)).toHaveLength(2);
  // The fixture only accepts logout with the current session's CSRF token.
  await page.getByRole('button', { name: 'Выйти' }).click();
  await expect(heading(page, 'Вход в CRM')).toBeVisible();
});

for (const lateStatus of [200, 401, 403]) {
  test('peer sign-in waits for in-flight reads and pagehide cancels late ' + lateStatus, async ({ context, page }) => {
    const oldList = Promise.withResolvers();
    const oldAvatar = Promise.withResolvers();
    const release = Promise.withResolvers();
    const original = fixtureSession(user, 'A');
    const fixture = await sharedSessionApi(context, null, async (kind, client, snapshot) => {
      if (client !== page || snapshot !== original) return;
      if (kind === 'list') oldList.resolve();
      else if (kind === 'avatar') oldAvatar.resolve();
      else return;
      await release.promise;
      if (kind === 'list') return lateStatus;
    });
    await page.addInitScript(() => {
      const fetchResource = window.fetch;
      window.cancelledWorkspaceReads = [];
      window.fetch = (input, options) => {
        if (typeof input === 'string' && input.startsWith('/api/v1/users')) {
          options?.signal?.addEventListener('abort', () => window.cancelledWorkspaceReads.push(input), { once: true });
        }
        return fetchResource(input, options);
      };
    });

    const peer = await context.newPage();
    try {
      await peer.goto('/');
      await expect(heading(peer, 'Вход в CRM')).toBeVisible();
      fixture.setSession(original);
      await page.goto('/#users');
      await Promise.all([oldList.promise, oldAvatar.promise]);

      await signInAs(peer, member);
      await expect.poll(() => peer.evaluate(async () => (await navigator.locks.query()).pending
        .some(lock => lock.name === 'crm-auth-session' && lock.mode === 'exclusive'))).toBe(true);
      await page.evaluate(() => window.dispatchEvent(new PageTransitionEvent('pagehide', { persisted: true })));
      await expect(peer.locator('.workspace-name')).toHaveText('Анна Иванова');
      await page.evaluate(() => window.dispatchEvent(new PageTransitionEvent('pageshow', { persisted: true })));
      await expect(page.locator('.workspace-name')).toHaveText('Анна Иванова');
      await expect(page.getByRole('alert')).toContainText('Нет доступа к разделу');
      const cancelled = await page.evaluate(() => window.cancelledWorkspaceReads);
      expect(cancelled.sort()).toEqual(['/api/v1/users', '/api/v1/users/' + user.id + '/avatar'].sort());
    } finally { release.resolve(); }
    await expect(nav(page)).toHaveCount(0);
    await expect(page.locator('.workspace-avatar img')).toHaveCount(0);
  });
}

test('returning to the tab checks the session even without a notification', async ({ context, page }) => {
  const fixture = await sharedSessionApi(context, fixtureSession(user, 'A'));
  await page.addInitScript(() => Object.defineProperty(globalThis, 'BroadcastChannel', { value: undefined }));
  await page.goto('/');
  await expect(nav(page)).toBeVisible();
  await page.evaluate(() => document.dispatchEvent(new Event('visibilitychange')));
  await expect(nav(page)).toBeVisible();
  expect(fixture.reads).toHaveLength(1);

  fixture.setSession(null);
  await page.evaluate(() => document.dispatchEvent(new Event('visibilitychange')));
  await expect(heading(page, 'Вход в CRM')).toBeVisible();
  await expect(nav(page)).toHaveCount(0);
});
