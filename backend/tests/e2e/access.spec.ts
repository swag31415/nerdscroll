import AxeBuilder from '@axe-core/playwright';
import type { Page } from '@playwright/test';
import { cardIds, cards, expect, getJson, slot, test, toast } from './helpers';

const SIZES = [['phone', 390, 844], ['desktop', 1440, 900]] as const;

async function check(page: Page, name: string) {
  const wide = await page.evaluate(() => document.documentElement.scrollWidth - innerWidth);
  expect(wide, `${name} scrolls sideways`).toBeLessThanOrEqual(0);
  const { violations } = await new AxeBuilder({ page }).withTags(['wcag2a', 'wcag2aa', 'wcag21a', 'wcag21aa', 'wcag22aa']).analyze();
  expect(violations.map(({ id, nodes }) => `${name}: ${id} ${nodes.slice(0, 3).map(({ target }) => target.join(' ')).join(' | ')}`)).toEqual([]);
  // Links inside a sentence are the one exception WCAG allows.
  const small = await page.evaluate(() => Array.from(document.querySelectorAll<HTMLElement>('button, a[href], select, input:not([type=checkbox]):not([type=radio])')).filter((node) => {
    const box = node.getBoundingClientRect();
    if (box.width === 0 || node.closest('p, figcaption, li p, .article-text, [inert]') || !node.checkVisibility({ visibilityProperty: true })) return false;
    return box.height < 43.5 || box.width < 43.5;
  }).map((node) => `${node.tagName} "${node.textContent?.trim().slice(0, 30) || node.getAttribute('aria-label')}" ${Math.round(node.getBoundingClientRect().width)}x${Math.round(node.getBoundingClientRect().height)}`));
  expect(small, `${name}: targets under 44px`).toEqual([]);
}

for (const [size, width, height] of SIZES) {
  test.describe(size, () => {
    test.use({ viewport: { width, height } });

    test('signed-out screens pass axe', async ({ page }) => {
      for (const path of ['welcome', 'signup', 'forgot', 'reset=abc']) {
        await page.goto(path.startsWith('reset') ? `/#${path}` : `/#/${path}`);
        await expect(page.locator('h1')).toBeVisible();
        if (path === 'signup') await expect(page.getByLabel('Email')).toBeVisible();
        await check(page, `${size} ${path}`);
      }
    });

    test('signed-in screens pass axe', async ({ page, reader }) => {
      test.setTimeout(120_000);
      expect(reader.email).toBeTruthy();
      const { items } = await getJson(page, '/api/feed?count=20');
      for (const { id } of items.slice(8, 20)) await page.request.put(`/api/articles/${id}/save`);
      const [first] = await cardIds(page);
      await check(page, `${size} feed`);
      await slot(page, first).getByRole('button', { name: 'Not for me' }).click();
      await check(page, `${size} reasons`);
      await page.getByRole('dialog').getByRole('button', { name: 'Skip' }).click();
      await expect(toast(page)).toBeVisible();
      await check(page, `${size} toast`);
      await cards(page).first().getByRole('button', { name: /Why/ }).click();
      await check(page, `${size} card back`);
      await page.goto(`/#/read/${first}`);
      await expect(page.locator('.article-text')).toBeVisible();
      await check(page, `${size} reader`);
      for (const path of ['binder', 'history', 'decks', 'tuning', 'account', 'start']) {
        await page.goto(`/#/${path}`);
        await expect(page.locator('h1')).toBeAttached();
        await page.waitForLoadState('networkidle');
        await check(page, `${size} ${path}`);
      }
    });
  });
}

test.describe('keyboard', () => {
  test.use({ viewport: { width: 1440, height: 900 } });

  test('the whole loop without a mouse', async ({ page, reader }) => {
    expect(reader.email).toBeTruthy();
    const ids = await cardIds(page);
    const focused = () => page.evaluate(() => document.activeElement?.id);
    await page.keyboard.press('j');
    await expect.poll(focused).toBe(`card-${ids[1]}`);
    await page.keyboard.press('k');
    await expect.poll(focused).toBe(`card-${ids[0]}`);
    await expect(page.locator(`#card-${ids[0]}`)).toBeInViewport();
    // Quick presses count one card each, even while the page is still moving.
    for (const key of ['j', 'j', 'j', 'k', 'k', 'j', 'k', 'k']) await page.keyboard.press(key);
    await expect.poll(focused).toBe(`card-${ids[0]}`);
    await expect(page.locator(`#card-${ids[0]}`)).toBeInViewport();
    await page.keyboard.press('s');
    await expect(slot(page, ids[0]).getByRole('button', { name: 'Saved' })).toBeVisible();
    await page.keyboard.press('u');
    await expect(slot(page, ids[0]).getByRole('button', { name: 'Save', exact: true })).toBeVisible();
    await page.keyboard.press('w');
    await expect(page.getByRole('heading', { name: 'Why you got this card' })).toBeFocused();
    await page.keyboard.press('w');
    await expect.poll(focused).toBe(`card-${ids[0]}`);
    await page.keyboard.press('r');
    await expect(page.locator('.article-text')).toBeVisible();
    // The keyboard's way to hold a link.
    await page.getByRole('link', { name: 'another' }).focus();
    await page.keyboard.press('n');
    await expect(page.getByRole('button', { name: 'Next card' })).toBeFocused();
    await page.keyboard.press('Escape');
    await page.keyboard.press('Escape');
    await expect.poll(focused).toBe(`card-${ids[0]}`);

    await page.keyboard.press('x');
    const sheet = page.getByRole('dialog', { name: 'Why not this one?' });
    await expect(sheet).toBeVisible();
    // Letters do nothing behind a dialog.
    await page.keyboard.press('j');
    await page.keyboard.press('s');
    await expect(sheet).toBeVisible();
    await page.keyboard.press('Escape');
    await expect(sheet).toHaveCount(0);
    await expect(page.locator(`#card-${ids[0]}`)).toHaveCount(0);
    await page.keyboard.press('u');
    await expect(page.locator(`#card-${ids[0]}`)).toBeVisible();

    await page.keyboard.press('?');
    await expect(page.getByRole('dialog', { name: 'All keys' })).toBeVisible();
    await page.getByRole('checkbox', { name: 'Use single-key shortcuts' }).uncheck();
    await page.keyboard.press('Escape');
    await page.keyboard.press('w');
    await expect(page.getByRole('heading', { name: 'Why you got this card' })).toHaveCount(0);
  });

  test('letters typed in a search box stay letters', async ({ page, reader }) => {
    expect(reader.email).toBeTruthy();
    await page.goto('/#/decks');
    const search = page.getByRole('searchbox', { name: 'Add a deck' });
    await search.click();
    await page.keyboard.type('jksxurw?');
    await expect(search).toHaveValue('jksxurw?');
    await expect(page.getByRole('dialog')).toHaveCount(0);
    await expect(page).toHaveURL(/#\/decks$/);
  });

  test('focus is easy to see, dark on parchment', async ({ page, reader }) => {
    expect(reader.email).toBeTruthy();
    const ring = () => page.evaluate(() => { const { outlineStyle, outlineWidth, outlineColor } = getComputedStyle(document.activeElement!); return `${outlineStyle} ${outlineWidth} ${outlineColor}`; });
    const [first] = await cardIds(page);
    await page.keyboard.press('k');
    await page.locator(`#card-${first}`).focus();
    await page.keyboard.press('Tab');
    await expect(page.locator(`#card-${first} .reason`)).toBeFocused();
    expect(await ring()).toBe('solid 3px rgb(20, 23, 56)');
    await page.keyboard.press('Tab');
    expect(await ring()).toBe('solid 3px rgb(79, 227, 210)');
  });

  test('controls announce their keys', async ({ page, reader }) => {
    expect(reader.email).toBeTruthy();
    const [first] = await cardIds(page);
    for (const [name, key] of [['Not for me', 'X'], ['Save', 'S']] as const) await expect(slot(page, first).getByRole('button', { name })).toHaveAttribute('aria-keyshortcuts', key);
    await expect(slot(page, first).getByRole('link', { name: 'Read' })).toHaveAttribute('aria-keyshortcuts', 'R');
  });
});

test('reduced motion stops the sheen and the flip', async ({ page, reader }) => {
  expect(reader.email).toBeTruthy();
  await page.emulateMedia({ reducedMotion: 'reduce' });
  await page.reload();
  const card = cards(page).first();
  await card.hover();
  await page.mouse.move(200, 200);
  await page.mouse.move(260, 220);
  expect(await card.evaluate((node) => (node as HTMLElement).style.getPropertyValue('--sheen'))).toBe('');
  await card.getByRole('button', { name: /Why/ }).click();
  const moving = await page.locator('.card.turned').evaluate((node) => node.getAnimations({ subtree: true }).length);
  expect(moving).toBe(0);
});
