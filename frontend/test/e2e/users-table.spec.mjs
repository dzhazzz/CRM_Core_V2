import { expect, test } from '@playwright/test';
import { join } from 'node:path';

const admin = { id: 'b1000000-0000-4000-8000-000000000001', login: 'test.admin',
  firstName: 'Елена', lastName: 'Морозова', middleName: null };
const another = { ...admin, id: 'b1000000-0000-4000-8000-000000000099', login: 'test.another' };
const member = { ...admin, id: 'b1000000-0000-4000-8000-000000000098', login: 'test.member',
  firstName: 'Анна', lastName: 'Лебедева' };
const row = { ...admin, email: 'e.morozova@example.test', position: 'Аналитик',
  phone: '+79991234567', telegram: null, whatsapp: null, max: null, status: 'active',
  createdAt: '2026-11-27T07:24:00.000Z', lastLoginAt: null, hasAvatar: false };
const names = [['Волкова', 'Мария'], ['Котов', 'Илья'], ['Лебедева', 'Анна'], ['Морозова', 'Елена'],
  ['Орлов', 'Никита'], ['Соколова', 'Дарья'], ['Петров', 'Артём'], ['Ильина', 'Вера'], ['Козлов', 'Денис'],
  ['Смирнова', 'Ольга'], ['Николаев', 'Павел'], ['Романова', 'Ирина'], ['Мельников', 'Антон'],
  ['Белова', 'Софья'], ['Фролов', 'Владимир'], ['Зайцева', 'Нина'], ['Павлова', 'Екатерина'],
  ['Семёнов', 'Глеб'], ['Титова', 'Светлана'], ['Маркелов', 'Тимур'], ['Кузьмина', 'Валерия'],
  ['Егоров', 'Алексей'], ['Борисова', 'Алиса'], ['Федотов', 'Игорь'], ['Морев', 'Максим']];
const rows = names.map(([lastName, firstName], index) => ({ ...row, lastName, firstName,
  id: 'b1000000-0000-4000-8000-' + String(index + 1).padStart(12, '0'),
  status: index % 4 === 1 ? 'disabled' : 'active',
}));
const marker = (code, status) => ({ status, json: { error: { code } } });
const pageResult = (items, size = 25, nextCursor = null, timeZone = 'Europe/Moscow') => ({
  json: { items, pageSize: size, nextCursor, timeZone },
});
const table = page => page.getByRole('table', { name: 'Пользователи' });
const column = (page, label) => page.getByRole('columnheader').filter({ hasText: label });
const gear = page => page.getByRole('button', { name: 'Настроить столбцы' });
const filter = (page, name) => page.getByRole('button', { name: 'Фильтр: ' + name, exact: true });
const listSize = page => page.getByLabel('На странице', { exact: true });
const viewStorage = page => page.evaluate(() => JSON.parse(localStorage.getItem('crm.users.columns.v1:b1000000-0000-4000-8000-000000000001')));

test.beforeEach(({ page }) => page.setViewportSize({ width: 1280, height: 800 }));

async function fixture(context, routeList, routeAvatar) {
  let active = admin;
  let token = 'A';
  const expiresAt = new Date(Date.now() + 3600000).toISOString();
  const requests = [];
  const exchanges = [];
  const session = () => ({ user: active, csrfToken: token.repeat(43), expiresAt });
  await context.route('**/api/v1/**', async route => {
    const { pathname, search, searchParams } = new URL(route.request().url());
    if (pathname === '/api/v1/initial-setup/status') return route.fulfill({ json: { completed: true } });
    if (pathname === '/api/v1/auth/session') {
      return route.fulfill(active ? { json: session() } : marker('session_required', 401));
    }
    if (pathname === '/api/v1/auth/logout') {
      expect(route.request().headers()['x-crm-csrf']).toBe(token.repeat(43));
      active = null;
      return route.fulfill({ status: 204 });
    }
    if (pathname === '/api/v1/auth/login') {
      const login = route.request().postDataJSON().login;
      active = [admin, another, member].find(user => user.login === login);
      token = 'E';
      return route.fulfill(active ? { json: session() } : marker('invalid_credentials', 401));
    }
    if (pathname === '/api/v1/users') {
      requests.push(search);
      const request = route.request();
      exchanges.push([request.method(), request.postData(), request.headers()['x-crm-csrf']]);
      if (!active) return route.fulfill(marker('session_required', 401));
      if (active === member) return route.fulfill(marker('permission_denied', 403));
      const response = await routeList(searchParams, active, requests.length);
      return route.fulfill(response).catch(error => {
        if (!/cancel|abort|closed|already handled/i.test(String(error))) throw error;
      });
    }
    if (routeAvatar && pathname.endsWith('/avatar')) return route.fulfill(routeAvatar(pathname.split('/').at(-2)));
    return route.fulfill(marker('avatar_not_found', 404));
  });
  Object.defineProperty(requests, 'exchanges', { value: exchanges });
  return requests;
}

async function setFilter(page, label, value) {
  await filter(page, label).click();
  const panel = page.getByRole('dialog', { name: 'Фильтр: ' + label });
  await panel.getByLabel('Фильтр: ' + label, { exact: true }).fill(value);
  await panel.getByRole('button', { name: 'Применить' }).click();
}

async function changeColumns(page, names, move) {
  await gear(page).click();
  const panel = page.getByRole('dialog', { name: 'Настройка столбцов' });
  for (const name of names) await panel.getByRole('checkbox', { name, exact: true }).check();
  if (move) await panel.getByRole('button', { name: 'Выше: ' + move, exact: true }).click();
  await panel.getByRole('button', { name: 'Применить' }).click();
  await expect(panel).toBeHidden();
}

async function screenshot(page, name) {
  const target = process.env.CRM_USERS_SCREENSHOTS_DIR;
  if (target && test.info().project.name === 'chromium') {
    await page.screenshot({ path: join(target, name + '.png'), animations: 'disabled' });
  }
}

test('reuses the verified first page and restores only ordered columns and widths for the same account', async ({ context, page }) => {
  const requests = await fixture(context, () => pageResult(rows, 25, 'opaque.25'));
  await page.setViewportSize({ width: 1280, height: 800 });
  await page.goto('/');
  await expect(table(page).getByText('Волкова', { exact: true })).toBeVisible();
  expect(await table(page).getByRole('columnheader').count()).toBe(2);
  expect(requests).toEqual(['']);
  expect(requests.exchanges).toEqual([['GET', null, undefined]]);
  await page.locator('.workspace-product').click();
  await screenshot(page, '01-users-list-1280x800');
  await page.getByRole('link', { name: 'Пользователи' }).click();
  await expect(page).toHaveURL(/#users$/);
  await expect(table(page).getByText('Волкова', { exact: true })).toBeVisible();
  expect(requests).toEqual(['']);

  await gear(page).focus();
  await page.keyboard.press('Enter');
  const panel = page.getByRole('dialog', { name: 'Настройка столбцов' });
  await expect(panel.getByRole('checkbox', { name: 'Фамилия', exact: true })).toBeFocused();
  await page.keyboard.press('Escape');
  await expect(panel).toBeHidden();
  await expect(gear(page)).toBeFocused();
  await gear(page).click();
  await expect(panel).toBeVisible();
  await screenshot(page, '02-column-settings-1280x800');
  await page.locator('.workspace-product').click();
  await changeColumns(page, ['Аватар', 'Статус', 'Должность', 'E-mail', 'Дата создания'], 'Имя');
  await expect(table(page).getByRole('columnheader').first()).toContainText('Имя');
  await expect(table(page).getByText('Неактивен', { exact: true }).first()).toBeVisible();
  await expect(table(page).getByText('27.11.2026 10:24', { exact: true }).first()).toBeVisible();
  const splitter = page.getByRole('separator', { name: 'Ширина столбца: Имя' });
  const oldWidth = Number(await splitter.getAttribute('aria-valuenow'));
  await splitter.focus();
  await page.keyboard.press('ArrowRight');
  await expect(splitter).toHaveAttribute('aria-valuenow', String(oldWidth + 16));
  const edge = await splitter.boundingBox();
  await page.mouse.move(edge.x + edge.width / 2, edge.y + edge.height / 2);
  await page.mouse.down();
  await page.mouse.move(edge.x + edge.width / 2 + 20, edge.y + edge.height / 2);
  await page.mouse.up();
  await expect(splitter).toHaveAttribute('aria-valuenow', String(oldWidth + 36));
  expect((await viewStorage(page)).find(item => item.id === 'firstName').width).toBe(oldWidth + 36);
  expect(requests).toEqual(['']);
  await screenshot(page, '03-expanded-list-1280x800');
  await page.reload();
  await expect(table(page).getByRole('columnheader').first()).toContainText('Имя');
  await expect(splitter).toHaveAttribute('aria-valuenow', String(oldWidth + 36));
  expect(requests).toEqual(['', '']);

  await page.setViewportSize({ width: 390, height: 844 });
  expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBe(390);
  const localScroll = page.getByLabel('Прокрутка таблицы пользователей');
  expect(await localScroll.evaluate(el => el.scrollWidth > el.clientWidth)).toBe(true);
  expect((await page.getByRole('button', { name: 'Далее', exact: true }).boundingBox()).y + 44).toBeLessThanOrEqual(844);
  await page.locator('.workspace-product').click();
  await screenshot(page, '04-expanded-list-390x844');
  await gear(page).click();
  await panel.getByRole('button', { name: 'Сбросить' }).click();
  await expect(table(page).getByRole('columnheader')).toHaveCount(2);
  expect((await viewStorage(page)).filter(item => item.visible)).toEqual([
    { id: 'lastName', visible: true }, { id: 'firstName', visible: true },
  ]);
});

test('sends exact combined filters, installation UTC bounds, sorting and cursor history', async ({ context, page }) => {
  let stale = false;
  const requests = await fixture(context, params => {
    const size = Number(params.get('pageSize') ?? 25);
    if (params.get('cursor') && stale) { stale = false; return marker('cursor_stale', 409); }
    return pageResult(params.has('cursor') ? [{ ...row, lastName: 'Вторая-страница' }] : [row], size,
      params.has('cursor') ? null : 'opaque+cursor');
  });
  await page.goto('/#users');
  await expect(table(page).getByText('Морозова', { exact: true })).toBeVisible();
  await changeColumns(page, ['Телефон', 'Дата создания', 'Последний вход', 'Статус']);
  await filter(page, 'Фамилия').click();
  let panel = page.getByRole('dialog', { name: 'Фильтр: Фамилия' });
  await panel.getByLabel('Фильтр: Фамилия').fill('  Мороз%_  ');
  await panel.getByRole('button', { name: 'Применить' }).click();
  const activeFilter = page.getByRole('button', { name: 'Фильтр: Фамилия (активен)', exact: true });
  await expect(activeFilter).toBeEnabled();
  await activeFilter.click();
  await expect(panel).toBeVisible();
  await screenshot(page, '05-column-filter-1280x800');
  await page.locator('.workspace-product').click();
  await setFilter(page, 'Телефон', '+7999');
  await expect(page.getByRole('button', { name: /Фильтр: Телефон \(активен\)/ })).toBeEnabled();
  await filter(page, 'Дата создания').click();
  panel = page.getByRole('dialog', { name: 'Фильтр: Дата создания' });
  await panel.getByLabel('С (включительно)').fill('2026-11-27T10:24');
  await panel.getByLabel('До (исключительно)').fill('2026-11-28T00:00');
  await panel.getByRole('button', { name: 'Применить' }).click();
  await expect(page.getByRole('button', { name: /Фильтр: Дата создания \(активен\)/ })).toBeEnabled();
  await filter(page, 'Статус').click();
  panel = page.getByRole('dialog', { name: 'Фильтр: Статус' });
  await panel.getByRole('combobox').selectOption('active');
  await panel.getByRole('button', { name: 'Применить' }).click();
  await page.getByRole('button', { name: 'Сортировка: Фамилия' }).click();
  await expect(column(page, 'Фамилия')).toHaveAttribute('aria-sort', 'ascending');
  await page.getByRole('button', { name: 'Сортировка: Фамилия' }).click();
  await expect(column(page, 'Фамилия')).toHaveAttribute('aria-sort', 'descending');
  await listSize(page).selectOption('10');
  const expected = {
    lastName: 'Мороз%_', phone: '+7999', createdAtFrom: '2026-11-27T07:24:00.000Z',
    createdAtTo: '2026-11-27T21:00:00.000Z', status: 'active', sortBy: 'lastName', sortDir: 'desc', pageSize: '10',
  };
  const lastQuery = () => Object.fromEntries(new URLSearchParams(requests.at(-1)));
  await expect.poll(lastQuery).toEqual(expected);
  expect(requests.at(-1)).toContain('phone=%2B7999');
  await page.getByRole('button', { name: 'Далее', exact: true }).click();
  await expect(table(page).getByText('Вторая-страница')).toBeVisible();
  expect(lastQuery()).toEqual({ ...expected, cursor: 'opaque+cursor' });
  await expect(page.getByRole('button', { name: 'Далее', exact: true })).toBeDisabled();
  await page.getByRole('button', { name: 'Назад', exact: true }).click();
  await expect(table(page).getByText('Морозова')).toBeVisible();
  expect(lastQuery()).toEqual(expected);
  stale = true;
  await page.getByRole('button', { name: 'Далее', exact: true }).click();
  await expect(page.getByRole('button', { name: 'Назад', exact: true })).toBeDisabled();
  await expect(table(page).getByText('Морозова')).toBeVisible();
  expect(Object.fromEntries(new URLSearchParams(requests.at(-2)))).toEqual({ ...expected, cursor: 'opaque+cursor' });
  expect(lastQuery()).toEqual(expected);

  await page.getByRole('button', { name: 'Фильтр: Статус (активен)', exact: true }).click();
  await page.getByRole('dialog').getByRole('button', { name: 'Очистить', exact: true }).click();
  const { status, ...withoutStatus } = expected;
  await expect.poll(lastQuery).toEqual(withoutStatus);
  await page.reload();
  await expect(table(page).getByText('Морозова')).toBeVisible();
  expect(requests.at(-1)).toBe('');
  await expect(listSize(page)).toHaveValue('25');
  await expect(column(page, 'Фамилия')).not.toHaveAttribute('aria-sort');
});

test('U06-D02 keeps options and the current page when a cursor query would exceed 4096 bytes', async ({ context, page }) => {
  const cursor = 'a'.repeat(179) + '.' + 'b'.repeat(43);
  const max = '界'.repeat(256);
  const whatsapp = length => '値'.repeat(171) + 'a'.repeat(length);
  const requests = await fixture(context, params => params.has('cursor')
    ? pageResult([{ ...row, lastName: 'Следующая' }])
    : pageResult([row], 25, cursor));
  const forward = page.getByRole('button', { name: 'Далее', exact: true });
  const back = page.getByRole('button', { name: 'Назад', exact: true });
  const budgetMessage = 'Сократите значения фильтров, чтобы запрос с курсором не превышал 4096 байт.';
  const lastParams = () => new URLSearchParams(requests.at(-1));
  await page.goto('/#users');
  await expect(table(page).getByText('Морозова')).toBeVisible();
  await changeColumns(page, ['MAX', 'WhatsApp', 'Последний вход']);
  await setFilter(page, 'MAX', max);
  await expect.poll(() => lastParams().get('max')).toBe(max);

  const whatsAppPanel = page.getByRole('dialog', { name: 'Фильтр: WhatsApp' });
  async function applyWhatsApp(length, active) {
    await page.getByRole('button', { name: 'Фильтр: WhatsApp' + (active ? ' (активен)' : ''), exact: true }).click();
    await whatsAppPanel.getByRole('textbox').fill(whatsapp(length));
    await whatsAppPanel.getByRole('button', { name: 'Применить' }).click();
  }
  for (const [length, bytes] of [[7, 4095], [8, 4096]]) {
    await applyWhatsApp(length, length === 8);
    await expect(whatsAppPanel).toBeHidden();
    await expect.poll(() => lastParams().get('whatsapp')).toBe(whatsapp(length));
    await forward.click();
    await expect(table(page).getByText('Следующая')).toBeVisible();
    expect(requests.at(-1).slice(1)).toHaveLength(bytes);
    expect(lastParams().get('cursor')).toBe(cursor);
    await back.click();
    await expect(table(page).getByText('Морозова')).toBeVisible();
    expect(lastParams().has('cursor')).toBe(false);
  }

  const requestCount = requests.length;
  await applyWhatsApp(9, true);
  await expect(whatsAppPanel.getByRole('alert')).toHaveText(budgetMessage);
  await expect(table(page).getByText('Морозова')).toBeVisible();
  expect(lastParams().get('whatsapp')).toBe(whatsapp(8));
  await page.keyboard.press('Escape');

  await page.getByRole('button', { name: 'Сортировка: Последний вход', exact: true }).click();
  await expect(page.getByRole('alert')).toHaveText(budgetMessage);
  await expect(column(page, 'Последний вход')).not.toHaveAttribute('aria-sort');
  await listSize(page).selectOption('100');
  await expect(listSize(page)).toHaveValue('25');
  expect(requests).toHaveLength(requestCount);

  await forward.click();
  await expect(table(page).getByText('Следующая')).toBeVisible();
  await expect(page.getByRole('alert')).toHaveCount(0);
  expect(requests.at(-1).slice(1)).toHaveLength(4096);
});

test('shows local date validation, loading, filtered empty, retry and permission loss', async ({ context, page }) => {
  const held = Promise.withResolvers();
  let unavailable = false;
  let denied = false;
  const requests = await fixture(context, async (params) => {
    if (denied) return marker('permission_denied', 403);
    if (unavailable) { unavailable = false; return marker('users_unavailable', 503); }
    if (params.get('lastName')) { await held.promise; return pageResult([], 25, null, 'America/New_York'); }
    return pageResult([row], 25, null, 'America/New_York');
  });
  try {
    await page.goto('/#users');
    await expect(table(page).getByText('Морозова')).toBeVisible();
    await changeColumns(page, ['Дата создания']);
    await filter(page, 'Дата создания').click();
    let panel = page.getByRole('dialog', { name: 'Фильтр: Дата создания' });
    await panel.getByLabel('С (включительно)').fill('2026-03-08T02:30');
    await panel.getByRole('button', { name: 'Применить' }).click();
    await expect(panel.getByRole('alert')).toContainText('однозначное время');
    await panel.getByLabel('С (включительно)').fill('2026-11-01T01:30');
    await panel.getByRole('button', { name: 'Применить' }).click();
    await expect(panel.getByRole('alert')).toContainText('однозначное время');
    expect(requests).toEqual(['']);
    await page.keyboard.press('Escape');
    await setFilter(page, 'Фамилия', 'Нет совпадения');
    await expect(page.getByRole('status')).toContainText('Загружаем пользователей');
    await expect(table(page).getByText('Морозова')).toHaveCount(0);
    await screenshot(page, '06-loading-1280x800');
    held.resolve();
    await expect(page.getByRole('status')).toHaveText('Ничего не найдено');
    await expect(page.getByText('Записей на странице: 0')).toBeVisible();
    await screenshot(page, '07-no-results-1280x800');
    unavailable = true;
    await page.getByRole('button', { name: 'Очистить фильтры' }).click();
    await expect(page.getByRole('alert')).toHaveText('Не удалось загрузить пользователей.');
    await expect(table(page).getByText('Морозова')).toHaveCount(0);
    await screenshot(page, '08-unavailable-1280x800');
    await page.getByRole('button', { name: 'Повторить' }).click();
    await expect(table(page).getByText('Морозова')).toBeVisible();
    denied = true;
    await page.getByRole('button', { name: 'Сортировка: Фамилия' }).click();
    await expect(page.getByRole('alert')).toHaveText('Нет доступа к разделу');
    await expect(page.getByRole('link', { name: 'Пользователи' })).toHaveCount(0);
    await expect(table(page)).toHaveCount(0);
    await screenshot(page, '09-access-denied-1280x800');
  } finally { held.resolve(); }
});

test('a late filtered page cannot publish after another tab changes the session', async ({ context, page }) => {
  const started = Promise.withResolvers();
  const release = Promise.withResolvers();
  await fixture(context, async params => {
    if (params.has('lastName')) {
      started.resolve();
      await release.promise;
      return pageResult([{ ...row, lastName: 'Устаревшая-строка' }]);
    }
    return pageResult([row]);
  });
  const peer = await context.newPage();
  try {
    await page.goto('/#users');
    await expect(table(page).getByText('Морозова')).toBeVisible();
    await changeColumns(page, ['E-mail']);
    await peer.goto('/');
    await expect(peer.getByRole('link', { name: 'Пользователи' })).toBeVisible();
    await page.evaluate(() => {
      window.staleRows = false;
      new MutationObserver(() => {
        if (document.body.textContent.includes('Устаревшая-строка')) window.staleRows = true;
      }).observe(document.body, { childList: true, subtree: true, characterData: true });
    });
    await setFilter(page, 'Фамилия', 'Проверка');
    await started.promise;
    await peer.getByRole('button', { name: 'Выйти' }).click();
    await expect.poll(() => peer.evaluate(async () => (await navigator.locks.query()).pending
      .some(lock => lock.name === 'crm-auth-session' && lock.mode === 'exclusive'))).toBe(true);
    await page.evaluate(() => dispatchEvent(new PageTransitionEvent('pagehide', { persisted: true })));
    await expect(peer.getByRole('heading', { name: 'Вход в CRM', exact: true })).toBeVisible();
    await peer.getByLabel('Логин').fill(another.login);
    await peer.getByLabel('Пароль', { exact: true }).fill('temporary browser fixture');
    await peer.getByRole('button', { name: 'Войти', exact: true }).click();
    await expect(peer.getByRole('link', { name: 'Пользователи' })).toBeVisible();
    await page.evaluate(() => dispatchEvent(new PageTransitionEvent('pageshow', { persisted: true })));
    await expect(table(page).getByText('Морозова')).toBeVisible();
    expect(await table(page).getByRole('columnheader').count()).toBe(2);
    release.resolve();
    expect(await page.evaluate(() => window.staleRows)).toBe(false);
    expect((await viewStorage(page)).find(item => item.id === 'email').visible).toBe(true);
  } finally { release.resolve(); }
});

test('reads displayed avatars under shared and renders initials when the image is unavailable', async ({ context, page }) => {
  const withAvatar = { ...row, id: another.id, hasAvatar: true };
  const withNoAvatar = { ...rows[2], id: member.id };
  const requested = [];
  await fixture(context, () => pageResult([withAvatar, withNoAvatar]), id => {
    requested.push(id);
    return marker(id === another.id ? 'avatar_storage_unavailable' : 'avatar_not_found', id === another.id ? 503 : 404);
  });
  await page.addInitScript(id => {
    const fetch = window.fetch;
    window.tableAvatarLocks = [];
    window.fetch = async (input, init) => {
      if (input === '/api/v1/users/' + id + '/avatar') {
        window.tableAvatarLocks.push((await navigator.locks.query()).held
          .filter(lock => lock.name === 'crm-auth-session').map(lock => lock.mode));
      }
      return fetch(input, init);
    };
  }, another.id);
  await page.goto('/#users');
  await expect(table(page).getByText('Морозова')).toBeVisible();
  expect(requested).toEqual([admin.id]);
  await changeColumns(page, ['Аватар']);
  await expect(table(page).getByTitle('Фотография недоступна')).toHaveText('ЕМ');
  await expect(table(page).getByTitle('Фотография не установлена')).toHaveText('АЛ');
  expect(requested).toEqual([admin.id, another.id]);
  expect(await page.evaluate(() => window.tableAvatarLocks)).toEqual([['shared']]);
});

test('U06-D01 publishes initials for a broken image under shared in the current session', async ({ context, page }) => {
  const withAvatar = { ...row, id: another.id, hasAvatar: true };
  await fixture(context, () => pageResult([withAvatar]), id => id === another.id
    ? { contentType: 'image/webp', body: 'invalid synthetic WebP' }
    : marker('avatar_not_found', 404));
  await page.addInitScript(() => {
    const lockRequest = navigator.locks.request.bind(navigator.locks);
    let activeReads = 0;
    let nativeError = false;
    window.avatarFallbackCommits = [];
    navigator.locks.request = (name, options, execute) => lockRequest(name, options, async lock => {
      const read = name === 'crm-auth-session' && lock.mode === 'shared';
      if (read) activeReads++;
      try { return await execute(lock); }
      finally { if (read) activeReads--; }
    });
    document.addEventListener('error', event => {
      if (event.target instanceof HTMLImageElement && event.target.closest('.users-avatar')) nativeError = event.isTrusted;
    }, true);
    new MutationObserver(records => {
      for (const { target } of records) {
        if (target.matches('.users-avatar[title="Фотография недоступна"]')) {
          window.avatarFallbackCommits.push({ nativeError, shared: activeReads > 0 });
        }
      }
    }).observe(document, { subtree: true, attributes: true, attributeFilter: ['title'] });
  });
  await page.goto('/#users');
  await expect(table(page).getByText('Морозова')).toBeVisible();
  await changeColumns(page, ['Аватар']);
  await expect(table(page).getByTitle('Фотография недоступна')).toHaveText('ЕМ');
  expect(await page.evaluate(() => window.avatarFallbackCommits)).toEqual([{ nativeError: true, shared: true }]);
});

test('a valid WebP stays displayed in the table', async ({ context, page }) => {
  const webp = Buffer.from('UklGRjoAAABXRUJQVlA4IC4AAADQAQCdASoCAAIAAUAmJaACdLoB+AADsAD+8dyP/VofLQ+Wh+59/8guWF1xGAAA', 'base64');
  const withAvatar = { ...row, id: another.id, hasAvatar: true };
  await fixture(context, () => pageResult([withAvatar]), id => id === another.id
    ? { contentType: 'image/webp', body: webp }
    : marker('avatar_not_found', 404));
  await page.goto('/#users');
  await expect(table(page).getByText('Морозова')).toBeVisible();
  await changeColumns(page, ['Аватар']);
  const avatar = table(page).locator('.users-avatar');
  await expect(avatar.locator('img')).toHaveJSProperty('naturalWidth', 2);
  await expect(avatar).toHaveText('');
  await expect(table(page).getByTitle('Фотография недоступна')).toHaveCount(0);
});
