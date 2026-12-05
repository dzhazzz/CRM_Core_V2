import { expect, test } from '@playwright/test';
import { createServer } from 'node:http';
import { once } from 'node:events';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { chromium, firefox, webkit } from 'playwright';

const admin = { id: 'a0000000-0000-4000-8000-000000000001', login: 'test.admin',
  firstName: 'Елена', lastName: 'Морозова', middleName: null };
const member = { ...admin, id: 'a0000000-0000-4000-8000-000000000002', login: 'test.member',
  firstName: 'Анна', lastName: 'Иванова' };
const expiry = new Date(Date.now() + 60 * 60_000).toISOString();
const authSession = (account, marker) => ({ user: account, csrfToken: marker.repeat(43), expiresAt: expiry });
const adminSession = authSession(admin, 'A');
const memberSession = authSession(member, 'E');
const list = { items: [], pageSize: 25, nextCursor: null, timeZone: 'UTC' };
const blocked = 'Состояние сессии не подтверждено';
const nav = page => page.getByRole('link', { name: 'Пользователи' });
const name = page => page.locator('.workspace-name');
const heading = (page, text = 'Вход в CRM') => page.getByRole('heading', { name: text, exact: true });

async function signIn(page) {
  await page.getByLabel('Логин').fill(member.login);
  await page.getByLabel('Пароль', { exact: true }).fill('isolated test password');
  await page.getByRole('button', { name: 'Войти', exact: true }).click();
}

async function observeLoginFetches(context) {
  await context.addInitScript(() => {
    const fetch = window.fetch;
    window.loginFetches = 0;
    window.fetch = (input, init) => {
      if (input === '/api/v1/auth/login' && init?.method === 'POST') window.loginFetches++;
      return fetch(input, init);
    };
  });
}

async function browserMarker(page) {
  return page.evaluate(async () => {
    const database = await new Promise((resolve, reject) => {
      const open = indexedDB.open('crm-session-coordination');
      open.onsuccess = () => resolve(open.result);
      open.onerror = () => reject(open.error);
    });
    try {
      const transaction = database.transaction('coordination');
      const request = transaction.objectStore('coordination').get('session');
      await new Promise((resolve, reject) => {
        transaction.oncomplete = resolve;
        transaction.onabort = reject;
      });
      return request.result;
    } finally { database.close(); }
  });
}

async function fixture({ pauseRead, loginResponse } = {}) {
  const reading = Promise.withResolvers();
  const releaseRead = Promise.withResolvers();
  const loginStarted = Promise.withResolvers();
  const releaseLogin = Promise.withResolvers();
  const calls = [];
  let adminReads = 0;
  const json = (response, status, body) => {
    response.writeHead(status, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
    response.end(JSON.stringify(body));
  };
  const error = (response, status, code) => json(response, status, { error: { code } });
  const server = createServer(async (request, response) => {
    try {
      const path = new URL(request.url, 'http://127.0.0.1').pathname;
      const cookie = /(?:^|; )coordination_test=(admin|member)(?:;|$)/.exec(request.headers.cookie ?? '')?.[1];
      if (path === '/api/v1/initial-setup/status') return json(response, 200, { completed: true });
      if (path === '/api/v1/auth/session') {
        calls.push(['session', cookie ?? 'none']);
        if (cookie === 'admin' && ++adminReads === pauseRead) {
          reading.resolve();
          await releaseRead.promise;
        }
        if (!cookie) return error(response, 401, 'session_required');
        return json(response, 200, cookie === 'admin' ? adminSession : memberSession);
      }
      if (path === '/api/v1/auth/login' && request.method === 'POST') {
        calls.push(['login']);
        await new Promise(resolve => { request.on('end', resolve); request.resume(); });
        if (loginResponse === 'disconnect before headers') {
          response.destroy();
          loginStarted.resolve();
          return;
        }
        if (loginResponse === 'redirect') {
          response.writeHead(302, { Location: '/unexpected-auth-redirect' }).end(loginStarted.resolve);
          return;
        }
        if (loginResponse === 'timeout before headers') {
          loginStarted.resolve();
          await releaseLogin.promise;
          return error(response, 503, 'auth_outcome_unknown');
        }
        response.writeHead(200, {
          'Content-Type': 'application/json', 'Cache-Control': 'no-store',
          'Set-Cookie': 'coordination_test=member; Path=/; HttpOnly; SameSite=Lax',
        });
        const payload = JSON.stringify(memberSession);
        response.write(payload.slice(0, 8), loginStarted.resolve);
        await releaseLogin.promise;
        return response.end(payload.slice(8));
      }
      if (path === '/unexpected-auth-redirect') {
        calls.push(['redirect']);
        return json(response, 200, memberSession);
      }
      if (path === '/api/v1/users') {
        calls.push(['users', cookie ?? 'none']);
        return cookie === 'admin' ? json(response, 200, list) : error(response, 403, 'permission_denied');
      }
      if (/^\/api\/v1\/users\/[a-f0-9-]+\/avatar$/.test(path)) {
        return error(response, 404, 'avatar_not_found');
      }
      if (path === '/fixture-admin') {
        response.setHeader('Set-Cookie', 'coordination_test=admin; Path=/; HttpOnly; SameSite=Lax');
        return response.end('fixture');
      }
      if (path === '/fixture-clear') {
        response.setHeader('content-type', 'text/html');
        return response.end('<!doctype html><title>CRM test site data</title>');
      }
      if (path === '/' || /^\/assets\/[a-z\d_-]+\.(?:js|css|svg)$/i.test(path)) {
        response.setHeader('content-type', path === '/' ? 'text/html' : path.endsWith('.js')
          ? 'application/javascript' : path.endsWith('.css') ? 'text/css' : 'image/svg+xml');
        return response.end(await readFile('frontend/dist' + (path === '/' ? '/index.html' : path)));
      }
      response.writeHead(404).end();
    } catch {
      if (!response.headersSent) response.writeHead(500);
      response.end();
    }
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const url = 'http://127.0.0.1:' + server.address().port;
  return { url, calls, reading: reading.promise, loginStarted: loginStarted.promise,
    releaseRead: releaseRead.resolve, releaseLogin: releaseLogin.resolve,
    async close() {
      releaseRead.resolve();
      releaseLogin.resolve();
      server.closeAllConnections();
      await new Promise(resolve => server.close(resolve));
    },
  };
}

for (const stage of ['initial session', 'final verification']) {
  test('DEC-111 orders sign-in against ' + stage + ' and holds the lock across Set-Cookie and body', async ({ context }) => {
    const local = await fixture({ pauseRead: stage === 'initial session' ? 1 : 2 });
    try {
      // The lock and marker must suffice with no notifications. Record the DOM at shared callback completion.
      await context.addInitScript(() => {
        Object.defineProperty(globalThis, 'BroadcastChannel', { value: undefined });
        const request = navigator.locks.request.bind(navigator.locks);
        window.committedWhileShared = false;
        navigator.locks.request = (name, options, execute) => request(name, options, async lock => {
          const value = await execute(lock);
          if (options.mode === 'shared' && document.querySelector('nav a[href="#users"]')) {
            window.committedWhileShared = true;
          }
          return value;
        });
      });
      const writer = await context.newPage();
      await writer.goto(local.url);
      await expect(heading(writer)).toBeVisible();
      await writer.evaluate(async () => (await fetch('/fixture-admin')).text());
      const reader = await context.newPage();
      await reader.goto(local.url);
      await local.reading;
      await signIn(writer);
      await expect.poll(() => writer.evaluate(async () => (await navigator.locks.query()).pending
        .some(lock => lock.name === 'crm-auth-session' && lock.mode === 'exclusive'))).toBe(true);
      expect(local.calls.filter(([kind]) => kind === 'login')).toHaveLength(0);
      local.releaseRead();
      await local.loginStarted;
      await expect.poll(async () => (await context.cookies(local.url))
        .find(cookie => cookie.name === 'coordination_test')?.value).toBe('member');
      const pending = await browserMarker(writer);
      expect(pending.state).toBe('pending');
      expect(await writer.evaluate(async () => (await navigator.locks.query()).held
        .some(lock => lock.name === 'crm-auth-session' && lock.mode === 'exclusive'))).toBe(true);
      await expect.poll(() => local.calls.filter(([, session]) => session === 'member')).toEqual([['session', 'member']]);

      if (stage === 'initial session') {
        await expect(name(reader)).toHaveCount(0);
        await expect(nav(reader)).toHaveCount(0);
        expect(local.calls.filter(([kind]) => kind === 'users')).toHaveLength(0);
      } else {
        expect(await reader.evaluate(() => window.committedWhileShared)).toBe(true);
      }
      await reader.evaluate(() => document.dispatchEvent(new Event('visibilitychange')));
      await expect(name(reader)).toHaveCount(0);
      await expect(nav(reader)).toHaveCount(0);
      expect(local.calls.filter(([, session]) => session === 'member')).toEqual([['session', 'member']]);

      local.releaseLogin();
      await expect(name(writer)).toHaveText('Анна Иванова');
      await expect(name(reader)).toHaveText('Анна Иванова');
      await expect(nav(reader)).toHaveCount(0);
      expect(await browserMarker(writer)).toEqual({ generation: pending.generation, state: 'stable' });
      expect(local.calls.filter(([kind]) => kind === 'login')).toHaveLength(1);
    } finally { await local.close(); }
  });
}

for (const failure of ['disconnect before headers', 'timeout before headers', 'redirect', 'closed writer']) {
  test('DEC-113 keeps pending after ' + failure + ', reload and lock release', async ({ browser, context }) => {
    const local = await fixture({ loginResponse: failure });
    try {
      await observeLoginFetches(context);
      const writer = await context.newPage();
      await writer.goto(local.url);
      await expect(heading(writer)).toBeVisible();
      if (failure === 'timeout before headers') await writer.clock.install();
      await signIn(writer);
      await local.loginStarted;
      if (failure === 'closed writer') {
        await expect.poll(() => local.calls).toContainEqual(['session', 'member']);
        await writer.close();
      } else {
        if (failure === 'timeout before headers') await writer.clock.fastForward(30_001);
        await expect(heading(writer, blocked)).toBeVisible();
        expect(await writer.evaluate(() => window.loginFetches)).toBe(1);
      }
      const reader = await context.newPage();
      await reader.goto(local.url);
      await expect(heading(reader, blocked)).toBeVisible();
      const marker = await browserMarker(reader);
      expect(marker).toEqual({ generation: expect.stringMatching(/^[a-f0-9-]{36}$/), state: 'pending' });
      expect(await reader.evaluate(async () => (await navigator.locks.query()).held)).toEqual([]);
      expect(await reader.getByRole('button', { name: /войти|повторить|очистить/i }).count()).toBe(0);
      await expect(reader.getByText(/фоновые процессы/)).toBeVisible();
      local.releaseLogin();
      await reader.reload();
      await expect(heading(reader, blocked)).toBeVisible();
      expect(await browserMarker(reader)).toEqual(marker);
      const expected = [['session', 'none'], ['login']];
      if (failure === 'closed writer') expected.push(['session', 'member']);
      if (failure === 'disconnect before headers') {
        // The browser may retry the connection below Fetch when no response bytes arrived.
        expect(local.calls[0]).toEqual(['session', 'none']);
        expect(local.calls.slice(1).length).toBeGreaterThan(0);
        for (const call of local.calls.slice(1)) expect(call).toEqual(['login']);
        expect(await reader.evaluate(() => window.loginFetches)).toBe(0);
      } else {
        expect(local.calls).toEqual(expected);
      }

      await context.close();
      // A fresh isolated context models a restarted browser with the CRM site data cleared.
      const cleared = await browser.newContext();
      try {
        const restored = await cleared.newPage();
        await restored.goto(local.url);
        await expect(heading(restored)).toBeVisible();
        expect(await browserMarker(restored)).toBeUndefined();
      } finally { await cleared.close(); }
    } finally { await local.close(); }
  });
}

for (const mechanism of ['Web Locks', 'IndexedDB']) {
  test('DEC-111 fails closed without ' + mechanism, async ({ context, page }) => {
    const local = await fixture();
    try {
      await context.addInitScript(mechanism => {
        if (mechanism === 'Web Locks') Object.defineProperty(navigator, 'locks', { value: undefined });
        else {
          Object.defineProperty(indexedDB, 'open', { value: () => { throw new DOMException('Denied', 'SecurityError'); } });
        }
      }, mechanism);
      await context.addCookies([{ name:'coordination_test', value:'admin', url:local.url, httpOnly:true }]);
      await page.goto(local.url);
      await expect(heading(page, 'Координация сессии недоступна')).toBeVisible();
      await expect(nav(page)).toHaveCount(0);
      await expect(page.getByRole('button', { name: /войти|выйти/i })).toHaveCount(0);
      expect(local.calls).toEqual([]);
    } finally { await local.close(); }
  });
}

test('DEC-111 does not send POST when the pending transaction aborts', async ({ context, page }) => {
  const local = await fixture();
  try {
    await context.addInitScript(() => {
      const put = IDBObjectStore.prototype.put;
      IDBObjectStore.prototype.put = function (value, key) {
        const request = put.call(this, value, key);
        if (this.name === 'coordination' && value.state === 'pending') this.transaction.abort();
        return request;
      };
    });
    await page.goto(local.url);
    await expect(heading(page)).toBeVisible();
    await signIn(page);
    await expect(heading(page, 'Координация сессии недоступна')).toBeVisible();
    expect(await browserMarker(page)).toBeUndefined();
    expect(local.calls).toEqual([['session', 'none']]);
  } finally { await local.close(); }
});

test('DEC-111 manual recovery requires browser restart and clearing CRM site data', async ({ browserName }) => {
  const local = await fixture({ loginResponse: 'disconnect before headers' });
  const browserType = { chromium, firefox, webkit }[browserName];
  const profile = await mkdtemp(join(tmpdir(), 'crm-recovery-'));
  let context;
  try {
    context = await browserType.launchPersistentContext(profile, { headless: true });
    await observeLoginFetches(context);
    const first = context.pages()[0] ?? await context.newPage();
    await first.goto(local.url);
    await expect(heading(first)).toBeVisible();
    await signIn(first);
    await expect(heading(first, blocked)).toBeVisible();
    expect(await first.evaluate(() => window.loginFetches)).toBe(1);
    const marker = await browserMarker(first);
    const callsBeforeRestart = local.calls.slice();
    await context.close();

    context = await browserType.launchPersistentContext(profile, { headless: true });
    const restarted = context.pages()[0] ?? await context.newPage();
    await restarted.goto(local.url);
    await expect(heading(restarted, blocked)).toBeVisible();
    expect(await browserMarker(restarted)).toEqual(marker);

    await restarted.goto(local.url + '/fixture-clear');
    await restarted.evaluate(async () => {
      await new Promise((resolve, reject) => {
        const clear = indexedDB.deleteDatabase('crm-session-coordination');
        clear.onsuccess = resolve;
        clear.onerror = reject;
        clear.onblocked = reject;
      });
      localStorage.clear();
      sessionStorage.clear();
    });
    await context.clearCookies();

    await restarted.goto(local.url);
    await expect(heading(restarted)).toBeVisible();
    expect(await browserMarker(restarted)).toBeUndefined();
    expect(local.calls).toEqual([...callsBeforeRestart, ['session', 'none']]);
  } finally {
    await context?.close();
    await local.close();
    await rm(profile, { recursive: true, force: true, maxRetries: 3 });
  }
});

test('DEC-111 browser back revalidates the workspace after a peer changes session', async ({ browserName }) => {
  const browserType = { chromium, firefox, webkit }[browserName];
  const browserOptions = browserName === 'chromium'
    ? { channel: 'chromium', ignoreDefaultArgs: ['--disable-back-forward-cache'] } : {};
  const context = await browserType.launchPersistentContext('', browserOptions);
  const local = await fixture();
  try {
    await context.addInitScript(() => {
      Object.defineProperty(globalThis, 'BroadcastChannel', { value: undefined });
      window.historyRestores = [];
      window.addEventListener('pageshow', event => window.historyRestores.push(event.persisted));
    });
    const writer = context.pages()[0] ?? await context.newPage();
    await writer.goto(local.url);
    await expect(heading(writer)).toBeVisible();
    await writer.evaluate(async () => (await fetch('/fixture-admin')).text());

    const reader = await context.newPage();
    await reader.goto(local.url);
    await expect(nav(reader)).toBeVisible();
    await reader.goto(local.url + '/fixture-clear');

    local.releaseLogin();
    await signIn(writer);
    await expect(name(writer)).toHaveText('Анна Иванова');
    await reader.evaluate(() => { setTimeout(() => history.back(), 0); });
    await expect(reader).toHaveURL(local.url + '/');
    await expect(name(reader)).toHaveText('Анна Иванова');
    await expect(nav(reader)).toHaveCount(0);
    if (browserName === 'chromium') {
      expect(await reader.evaluate(() => window.historyRestores)).toEqual([false, true]);
    }
  } finally {
    await context.close();
    await local.close();
  }
});
