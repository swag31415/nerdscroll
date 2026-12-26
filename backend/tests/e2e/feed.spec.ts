import { cardIds, cards, expect, getJson, number, slot, test, toast } from './helpers';

test('the feed deals without repeats and counts what was seen', async ({ page, reader }) => {
  expect(reader.email).toBeTruthy();
  for (const least of [20, 30]) {
    await cards(page).last().scrollIntoViewIfNeeded();
    await expect.poll(() => cards(page).count()).toBeGreaterThanOrEqual(least);
  }
  const ids = await cardIds(page);
  expect(new Set(ids).size).toBe(ids.length);
  await page.evaluate(() => scrollTo(0, 0));
  await expect.poll(async () => (await getJson(page, '/api/me/history?count=30')).items.map(({ id }: { id: string }) => id)).toContain(ids[0]);
  // Every card names its licences, and photos are really shown.
  for (const credit of await page.locator('.card .credit').allTextContents()) expect(credit).toMatch(/^Text: Wikipedia, CC BY-SA 4\.0 · (Photo: .+, CC BY-SA 4\.0, tinted|No lead image)$/);
  await expect.poll(() => page.locator('.card .photo img').first().evaluate((image) => (image as HTMLImageElement).naturalWidth)).toBeGreaterThan(0);
  // Foil follows Wikipedia's rating and nothing else.
  for (const [look, words] of [['foil', 'Good article'], ['gilt', 'Featured article']]) {
    for (const text of await page.locator(`.card.${look} .quality`).allTextContents()) expect(text).toContain(words);
  }
  await expect(page.locator('.card.plain .quality', { hasText: /Good article|Featured/ })).toHaveCount(0);
});

test('hostile titles show as text', async ({ page, reader }) => {
  expect(reader.email).toBeTruthy();
  const hostile = page.locator('.card h2', { hasText: '<img src=x' });
  for (let tries = 0; tries < 8 && await hostile.count() === 0; tries += 1) {
    await cards(page).last().scrollIntoViewIfNeeded();
    await page.waitForTimeout(400);
  }
  await expect(hostile.first()).toBeAttached();
  expect(await page.evaluate(() => (window as unknown as { __xss?: number }).__xss)).toBeUndefined();
});

test('the card back adds up, and its buttons change the deck', async ({ page, reader }) => {
  expect(reader.email).toBeTruthy();
  const { items } = await getJson(page, '/api/feed?count=10');
  const [first] = await cardIds(page);
  const shown = number((await page.locator(`#card-${first} .score`).textContent())!.split('·')[0]);
  await page.locator(`#card-${first}`).getByRole('button', { name: /Why/ }).click();
  await expect(page.getByRole('heading', { name: 'Why you got this card' })).toBeVisible();
  const parts = (await page.locator('.term .line .mono').allTextContents()).map(number);
  expect(parts.reduce((total, part) => total + part, 0)).toBe(shown);
  await expect(page.locator('.sum b')).toHaveText(`= ${shown}`);
  expect(items.length).toBeGreaterThan(0);

  // How widely it is read appears here, says it does not count, and is nowhere on the front.
  await expect(page.locator('.stock-back .note')).toContainText(/which doesn't change the score|no page-view figure/);
  const more = page.getByRole('button', { name: 'More like this' });
  await more.click();
  await expect(toast(page)).toContainText(/^More .+: now \d+% of your feed|is now one of your decks/);
  await toast(page).getByRole('button', { name: 'Undo' }).click();
  await expect(toast(page)).toHaveText('Undone');
  await page.getByRole('button', { name: 'Back to the card' }).click();
  await expect(page.locator(`#card-${first}`)).toBeInViewport();
  await expect(cards(page).filter({ hasText: 'Read by' })).toHaveCount(0);
});

test('a term can be negative', async ({ page, reader }) => {
  expect(reader.email).toBeTruthy();
  // Passing on cards takes points off similar ones.
  for (const { id } of (await getJson(page, '/api/feed?count=6')).items) await page.request.put(`/api/articles/${id}/dismiss`, { data: { reason: '' } });
  await page.reload();
  await expect(cards(page).first()).toBeVisible();
  const { items } = await getJson(page, '/api/feed?count=30');
  expect(items.some((item: { why: { terms: Array<{ value: number }> } }) => item.why.terms.some(({ value }) => value < 0))).toBe(true);
  for (let at = 0; at < 10; at += 1) {
    await cards(page).nth(at).getByRole('button', { name: /Why/ }).click();
    const parts = (await page.locator('.term .line .mono').allTextContents()).map(number);
    await expect(page.locator('.total b')).toHaveText(String(parts.reduce((total, part) => total + part, 0)));
    if (parts.some((part) => part < 0)) {
      await expect(page.locator('.term .mono.bad').first()).toContainText('−');
      return;
    }
    await page.getByRole('button', { name: 'Back to the card' }).click();
  }
  throw new Error('No card with a negative term came up');
});

test('save and unsave', async ({ page, reader }) => {
  expect(reader.email).toBeTruthy();
  const [first] = await cardIds(page);
  const saved = async () => (await getJson(page, '/api/me/saved')).items.map(({ id }: { id: string }) => id);
  await slot(page, first).getByRole('button', { name: 'Save' }).click();
  await expect(toast(page)).toContainText('Saved to your binder');
  await expect(slot(page, first).getByRole('button', { name: 'Saved' })).toHaveAttribute('aria-pressed', 'true');
  await expect.poll(saved).toEqual([first]);
  await slot(page, first).getByRole('button', { name: 'Saved' }).click();
  await expect(toast(page)).toContainText('Taken out of your binder');
  await expect.poll(saved).toEqual([]);
  await toast(page).getByRole('button', { name: 'Undo' }).click();
  await expect.poll(saved).toEqual([first]);
});

test('not for me: every reason, and undo', async ({ page, reader }) => {
  expect(reader.email).toBeTruthy();
  const dismissed = async (id: string) => (await getJson(page, '/api/me/history?count=50')).items.find((item: { id: string }) => item.id === id)?.state.dismissed ?? false;
  const say: Array<[RegExp, RegExp]> = [
    [/^Skip$/, /Hidden\. Similar cards count for a little less/], [/I already know this/, /You know this one/],
    [/Too niche for me/, /Fewer obscure picks for a month/], [/The article is poor/, /needs work/], [/^Not into .+ right now/, /^(Muted .+ for a week|Hidden)/],
  ];
  for (const [choice, answer] of say) {
    const [first] = await cardIds(page);
    await slot(page, first).getByRole('button', { name: 'Not for me' }).click();
    await expect(page.getByRole('dialog', { name: 'Why not this one?' })).toBeVisible();
    await page.getByRole('dialog').getByRole('button', { name: choice }).click();
    await expect(toast(page)).toContainText(answer);
    await expect(page.locator(`#card-${first}`)).toHaveCount(0);
    await toast(page).getByRole('button', { name: 'Undo' }).click();
    await expect(page.locator(`#card-${first}`)).toBeVisible();
    await expect(toast(page)).toHaveText('Undone');
    expect(await dismissed(first)).toBe(false);
  }
  expect((await getJson(page, '/api/decks')).mutes).toEqual([]);
});

test('a missing photo falls back to the deck pattern', async ({ page, reader, errors }) => {
  expect(reader.email).toBeTruthy();
  errors.expected.push(/404|ERR_FAILED/);
  await page.context().route('https://thumb.wikimedia.org/**', (route) => route.fulfill({ status: 404 }));
  await page.reload();
  await expect(cards(page).first()).toBeVisible();
  await expect(cards(page).first().locator('.pattern')).toBeVisible();
  await expect(cards(page).first().locator('.photo')).toHaveCount(0);
});

test.describe('restocking', () => {
  test.use({ topics: ['category:Tiny category'] });
  test('an exhausted feed offers a way on', async ({ page, reader }) => {
    expect(reader.email).toBeTruthy();
    await page.request.patch('/api/preferences', { data: { wildRate: 0 } });
    await page.route('**/api/feed?*', async (route) => {
      const response = await route.fetch();
      const body = await response.json();
      await route.fulfill({ response, json: { ...body, items: [], moments: [], hasMore: false } });
    });
    await page.reload();
    await expect(page.getByRole('heading', { name: "That's every card for now" })).toBeVisible();
    await expect(page.getByRole('link', { name: 'Add another deck' })).toBeVisible();
  });
});

const page0 = (change: (body: any) => any) => async (route: import('@playwright/test').Route) => {
  const response = await route.fetch();
  await route.fulfill({ response, json: change(await response.json()) });
};

test('restocking, recap and resurfacing cards', async ({ page, reader }) => {
  expect(reader.email).toBeTruthy();
  // These depend on days of use, so the page gets a server answer in the documented shape.
  await page.route('**/api/feed?*', page0((body) => {
    const [a, b, c] = body.items;
    return {
      ...body, hasMore: false, items: [a, b],
      moments: [
        { type: 'recap', afterArticleId: a.id, topic: { type: 'category', label: 'Roman law', key: 'category:Roman law' }, reads: [a, b, c].map(({ id, title }) => ({ articleId: id, title, readMs: 90_000 })), goDeeper: c },
        { type: 'resurface', afterArticleId: b.id, savedAt: new Date(Date.now() - 21 * 86_400_000).toISOString(), article: c },
      ],
      status: { filling: true, topics: body.status.topics.map((topic: object) => ({ ...topic, status: 'filling', articleCount: 12, targetCount: 60 })) },
    };
  }));
  await page.reload();
  await expect(page.getByRole('heading', { name: 'You read 3 cards about Roman law' })).toBeVisible();
  await expect(page.getByRole('link', { name: /^Go deeper: / })).toBeVisible();
  await expect(page.locator('.resurface')).toContainText('SAVED 3 WEEKS AGO');
  await expect(page.getByRole('heading', { name: 'Restocking the shelves' })).toBeVisible();
});

test('a failing feed says so and tries again', async ({ page, reader, errors }) => {
  expect(reader.email).toBeTruthy();
  errors.expected.push(/503/);
  let broken = true;
  await page.route('**/api/feed?*', (route) => (broken ? route.fulfill({ status: 503, headers: { 'retry-after': '40' }, json: { error: 'Try again soon', code: 'BUSY' } }) : route.continue()));
  await page.reload();
  await expect(page.getByRole('heading', { name: "The next cards didn't arrive" })).toBeVisible();
  await expect(page.getByRole('alert')).toContainText(/try again in \d+ seconds/);
  broken = false;
  await page.getByRole('button', { name: 'Try now' }).click();
  await expect(cards(page).first()).toBeVisible();
});
