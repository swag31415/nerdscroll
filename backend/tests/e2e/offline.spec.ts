import { cards, expect, getJson, test } from './helpers';

test.use({ serviceWorkers: 'allow' });

test('kept cards open without a connection, and go when signing out', async ({ page, context, reader, errors }) => {
  expect(reader.email).toBeTruthy();
  errors.expected.push(/ERR_INTERNET_DISCONNECTED|Failed to load resource/);
  await page.evaluate(() => navigator.serviceWorker.ready);
  const { cards: dealt } = await getJson(page, '/api/feed/offline?count=50');
  const wanted = dealt.filter(({ image }: { image: object | null }) => image).length;
  await expect.poll(() => page.evaluate(async () => (await (await caches.open('offline-photos')).keys()).length)).toBeGreaterThanOrEqual(Math.min(wanted, 3));

  await context.setOffline(true);
  await expect(page.getByText(/You're offline\. Cards already dealt are still here/)).toBeVisible();
  await page.reload();
  await expect(page.getByText(/You're offline\. Showing \d+ cards? kept on this device/)).toBeVisible();
  expect(await page.locator('.card h2').count()).toBeGreaterThan(5);
  await expect.poll(() => page.locator('.card .photo img').first().evaluate((image) => (image as HTMLImageElement).naturalWidth)).toBeGreaterThan(0);

  await context.setOffline(false);
  await expect(cards(page).first()).toBeVisible({ timeout: 15_000 });
  await page.goto('/#/account');
  await expect(page.getByRole('button', { name: /Cards kept offline Last \d+/ })).toBeVisible();
  await page.getByRole('button', { name: 'Sign out', exact: true }).click();
  await expect(page.getByRole('button', { name: 'Sign in' })).toBeVisible();
  expect(await page.evaluate(() => caches.keys())).not.toContain('offline-cards');
});
