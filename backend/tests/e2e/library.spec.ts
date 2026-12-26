import { expect, getJson, slot, cardIds, test, toast } from './helpers';

const saveSome = async (page: import('@playwright/test').Page, count: number) => {
  const { items } = await getJson(page, '/api/feed?count=20');
  for (const { id } of items.slice(0, count)) await page.request.put(`/api/articles/${id}/save`);
  return items.slice(0, count) as Array<{ id: string; title: string }>;
};

test('binder: empty, search, filter, list and unsave several', async ({ page, reader }) => {
  expect(reader.email).toBeTruthy();
  await page.goto('/#/binder');
  await expect(page.getByRole('heading', { name: 'Your binder is empty' })).toBeVisible();
  const saved = await saveSome(page, 6);
  await page.reload();
  const list = page.getByRole('list', { name: 'Saved cards' }).getByRole('listitem');
  await expect(list).toHaveCount(6);
  await expect(page.getByText('6 saved')).toBeVisible();

  const search = page.getByRole('searchbox', { name: 'Search your binder' });
  await search.fill(/Article (\d+)/.exec(saved[0].title)![0]);
  await expect(list).toHaveCount(1);
  await search.fill('zzz');
  await expect(page.getByRole('heading', { name: 'Nothing here matches' })).toBeVisible();
  await search.fill('');
  await expect(list).toHaveCount(6);
  await page.getByLabel('Sort').selectOption('Best rated');
  await page.getByRole('button', { name: 'List view' }).click();
  await expect(page.locator('.rows')).toBeVisible();

  await page.getByRole('button', { name: 'Select' }).click();
  await list.nth(0).getByRole('button').click();
  await list.nth(1).getByRole('button').click();
  await page.getByRole('button', { name: 'Unsave' }).click();
  await expect(list).toHaveCount(4);
  await expect(toast(page)).toContainText('Took 2 cards out');
  await toast(page).getByRole('button', { name: 'Undo' }).click();
  await expect(list).toHaveCount(6);
});

test('decks: add, no results, remove, undo', async ({ page, reader }) => {
  expect(reader.email).toBeTruthy();
  await page.goto('/#/decks');
  const search = page.getByRole('searchbox', { name: 'Add a deck' });
  const mine = page.getByRole('list', { name: 'Your decks' });
  await search.fill('tiny');
  await page.getByRole('button', { name: 'Add Tiny category', exact: true }).click();
  await expect(toast(page)).toContainText('Added Tiny category');
  await expect(mine).toContainText('Tiny category');
  await page.getByRole('button', { name: 'Remove Tiny category' }).click();
  await expect(mine).not.toContainText('Tiny category');
  await toast(page).getByRole('button', { name: 'Undo' }).click();
  await expect(mine).toContainText('Tiny category');

  await page.route('**/api/topics/search?*', (route) => route.fulfill({ json: { partial: false, suggestions: [] } }));
  await search.fill('phisics');
  await expect(page.getByRole('heading', { name: 'Nothing called “phisics”' })).toBeVisible();
  await expect(page.getByRole('button', { name: 'Physics', exact: true })).toBeVisible();
});

test('learned topics can become a deck or be muted', async ({ page, reader }) => {
  expect(reader.email).toBeTruthy();
  await saveSome(page, 12);
  await page.goto('/#/decks');
  const mute = page.getByRole('button', { name: /^Mute / }).first();
  const label = (await mute.getAttribute('aria-label'))!.slice(5);
  await mute.click();
  await expect(toast(page)).toContainText(`Muted ${label} for a week`);
  await page.getByRole('button', { name: `Unmute ${label}` }).click();
  await expect(page.getByRole('button', { name: `Unmute ${label}` })).toHaveCount(0);
  await page.getByRole('button', { name: /^Make a deck of / }).first().click();
  await expect(toast(page)).toContainText('Added');
});

test('tuning: wild cards and a clean slate', async ({ page, reader }) => {
  expect(reader.email).toBeTruthy();
  await saveSome(page, 12);
  await page.goto('/#/tuning');
  await expect(page.locator('.rate')).toHaveText('1 IN 5');
  await page.getByRole('slider', { name: 'Wild cards' }).fill('50');
  await expect(page.locator('.rate')).toHaveText('1 IN 2');
  await expect.poll(async () => (await getJson(page, '/api/decks')).wildRate).toBe(0.5);
  await expect(page.locator('.share', { hasText: 'Wild cards' })).toContainText('50%');
  await expect(page.getByText(/THIS WEEK · SEEN \d+ · SAVED 12/)).toBeVisible();

  expect((await getJson(page, '/api/decks/learned')).topics.length).toBeGreaterThan(0);
  await page.getByRole('button', { name: /Reset what the feed has learned/ }).click();
  await page.getByRole('dialog').getByRole('button', { name: 'Reset learning' }).click();
  await expect(toast(page)).toContainText('clean slate');
  expect((await getJson(page, '/api/decks/learned')).topics).toEqual([]);
  expect((await getJson(page, '/api/me/saved')).total).toBe(12);
});

test('history says what happened to each card', async ({ page, reader }) => {
  expect(reader.email).toBeTruthy();
  const [first] = await cardIds(page);
  await expect.poll(async () => (await getJson(page, '/api/me/history')).items.length).toBeGreaterThan(0);
  await slot(page, first).getByRole('button', { name: 'Not for me' }).click();
  await page.getByRole('button', { name: /I already know this/ }).click();
  await expect(toast(page)).toBeVisible();
  await page.goto('/#/history');
  await expect(page.getByRole('heading', { name: 'Today' })).toBeVisible();
  await expect(page.getByText('Not for me: already know this')).toBeVisible();
});

test('account: name, password and deletion', async ({ page, reader, errors }) => {
  errors.expected.push(/401|403/);
  await page.goto('/#/account');
  await expect(page.getByText(reader.email)).toHaveCount(0);
  await page.getByRole('button', { name: /^Name/ }).click();
  await page.getByLabel('Name', { exact: true }).fill('Grace Example');
  await page.getByRole('button', { name: 'Save name' }).click();
  await expect(page.locator('.who')).toContainText('Grace Example');
  await page.getByRole('button', { name: /^Password/ }).click();
  await page.getByLabel('Current password').fill('wrong-password');
  await page.getByLabel('New password').fill('another-password');
  await page.getByRole('dialog').getByRole('button', { name: 'Change password' }).click();
  await expect(page.locator('dialog .error-text')).toBeVisible();
  await page.getByLabel('Current password').fill('correct-horse');
  await page.getByRole('dialog').getByRole('button', { name: 'Change password' }).click();
  await expect(toast(page)).toContainText('Password changed');
  await page.getByRole('button', { name: /^Delete account/ }).click();
  await page.getByLabel('Your password').fill('another-password');
  await page.getByRole('button', { name: 'Delete my account' }).click();
  await expect(page.getByRole('button', { name: 'Sign in' })).toBeVisible();
  expect((await getJson(page, '/api/me')).authenticated).toBe(false);
});

test('library admin', async ({ page, reader }) => {
  // Members never reach it.
  await page.goto('/#/admin');
  await expect(page.getByRole('heading', { name: 'Library admin' })).toHaveCount(0);
  await page.context().clearCookies();
  await page.goto('/#/welcome');
  await page.reload();
  await page.getByLabel('Email').fill('admin@example.com');
  await page.getByLabel('Password').fill('correct-horse');
  await page.getByRole('button', { name: 'Sign in' }).click();
  await expect(page.getByRole('heading', { name: 'What should we stock for you?' })).toBeVisible();
  await page.goto('/#/admin');
  await expect(page.getByRole('heading', { name: 'Library admin' })).toBeVisible();
  await expect(page.getByRole('row', { name: /Physics Ready/ })).toBeVisible();
  await expect(page.locator('.members')).toContainText(reader.email);
  await expect(page.getByRole('heading', { name: 'Invite codes' })).toHaveCount(0);
});
