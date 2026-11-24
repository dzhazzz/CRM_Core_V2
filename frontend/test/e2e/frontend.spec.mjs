import { expect, test } from '@playwright/test';

for (const [layout, viewport] of Object.entries({
  desktop: { width: 1280, height: 800 },
  mobile: { width: 390, height: 844 },
})) {
  test(`React mounts and fits the ${layout} viewport`, async ({ page }) => {
    const errors = [];
    const assets = [];
    page.on('pageerror', (error) => errors.push(error.message));
    page.on('response', (response) => {
      const path = new URL(response.url()).pathname;
      if (path.startsWith('/assets/')) assets.push({ path, status: response.status() });
    });
    await page.setViewportSize(viewport);

    const response = await page.goto('/');
    expect(response?.status()).toBe(200);
    await expect(page.locator('html')).toHaveAttribute('lang', 'ru');
    await expect(page.getByRole('heading', { name: 'CRM_Core_V2' })).toBeVisible();
    await expect(page.getByText('Веб-интерфейс доступен.')).toBeVisible();
    await expect(page.getByRole('main')).toHaveCSS('border-top-color', 'rgb(32, 85, 186)');
    expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(viewport.width);
    expect(assets.some(({ path, status }) => path.endsWith('.js') && status === 200)).toBe(true);
    expect(assets.some(({ path, status }) => path.endsWith('.css') && status === 200)).toBe(true);
    expect(errors).toEqual([]);
  });
}
