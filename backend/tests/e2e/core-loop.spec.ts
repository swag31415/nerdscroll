import { expect, test } from '@playwright/test';

const PIXEL = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==', 'base64');
type Item = { id: string };

test('register, pick topics, scroll three pages, save, dismiss, why', async ({ page }) => {
  const errors: string[] = [];
  page.on('pageerror', (error) => errors.push(error.message));
  // A blocked image or script shows up here as a Content Security Policy error.
  page.on('console', (message) => { if (message.type() === 'error') errors.push(message.text()); });
  await page.route('https://thumb.wikimedia.org/**', (route) => route.fulfill({ contentType: 'image/png', body: PIXEL }));
  const listed = async (path: string): Promise<string[]> => (
    (await (await page.request.get(path)).json()).items.map((item: Item) => item.id)
  );

  await page.goto('/');
  await page.locator('#register-email').fill('reader@example.com');
  await page.locator('#register-password').fill('correct-horse');
  await page.getByRole('button', { name: 'Register' }).click();

  // One topic is hostile: it must show as text and must not run.
  const hostile = '<img src=x onerror=window.__xss=1>';
  for (const topic of ['Physics', 'Category:Roman law', hostile]) {
    await page.locator('#topic-input').fill(topic);
    await page.getByRole('button', { name: 'Add topic' }).click();
  }
  await expect(page.locator('.chip').nth(2)).toHaveText(`${hostile} ×`);
  await page.getByRole('button', { name: 'Save interests' }).click();

  // The feed fills by itself: no admin loaded anything.
  const cards = page.locator('.article-card');
  await expect(cards.first()).toBeVisible({ timeout: 20_000 });
  for (const pages of [2, 3]) {
    await cards.last().scrollIntoViewIfNeeded();
    await expect.poll(() => cards.count()).toBeGreaterThanOrEqual(pages * 10);
  }
  await expect.poll(() => page.locator('.article-thumb').first().evaluate((image) => (image as HTMLImageElement).naturalWidth)).toBeGreaterThan(0);
  const ids = await cards.evaluateAll((nodes) => nodes.map((node) => (node as HTMLElement).dataset.articleId!));
  expect(new Set(ids).size).toBe(ids.length);

  // Why: the parts shown add up to the score shown.
  const card = cards.first();
  await card.scrollIntoViewIfNeeded();
  await card.locator('summary').click();
  const parts = await card.locator('.why li').allTextContents();
  const total = parts.reduce((sum, part) => sum + Number(part.split('=')[1]), 0);
  await expect(card.locator('.score-pill')).toHaveText(`${Math.round(total * 100)} score`);

  // A card on screen for a second counts as viewed.
  await expect.poll(() => listed('/api/me/history?count=30')).toContain(ids[0]);

  await card.getByRole('button', { name: 'Save' }).click();
  await expect(card.getByRole('button', { name: 'Saved' })).toBeVisible();
  expect(await listed('/api/me/saved')).toEqual([ids[0]]);

  const dismissed = page.locator(`[data-article-id="${ids[1]}"]`);
  await dismissed.getByRole('button', { name: 'Not for me' }).click();
  await expect(dismissed).toHaveCount(0);

  // A new feed drops the viewed and dismissed cards and brings unread ones back.
  const viewed = new Set(await listed('/api/me/history?count=30'));
  const unread = ids.slice(2).filter((id) => !viewed.has(id));
  expect(unread.length).toBeGreaterThan(0);
  const fresh = await listed('/api/feed?count=30');
  expect(fresh).not.toContain(ids[0]);
  expect(fresh).not.toContain(ids[1]);
  expect(fresh.some((id) => unread.includes(id))).toBe(true);

  await page.reload();
  await expect(cards.first()).toBeVisible();
  await page.goto('/analytics.html');
  await expect(page.locator('#recent-recommendations .table-row').first()).toBeVisible();

  expect(await page.evaluate(() => (window as unknown as { __xss?: number }).__xss)).toBeUndefined();
  expect(errors).toEqual([]);
});
