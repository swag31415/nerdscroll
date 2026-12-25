import { cardIds, cards, expect, getJson, slot, test, toast } from './helpers';

test('read here: safe text, licences, links and size', async ({ page, reader }) => {
  expect(reader.email).toBeTruthy();
  const ids = await cardIds(page);
  const { items } = await getJson(page, '/api/feed?count=10');
  expect(items.length).toBeGreaterThan(0);
  await slot(page, ids[0]).getByRole('link', { name: 'Read' }).click();
  const text = page.locator('.article-text');
  await expect(text).toContainText('links to');
  // Nothing hostile or unwanted from the article's own HTML.
  await expect(text.locator('script, style, iframe, [onclick], [onerror], [style]')).toHaveCount(0);
  await expect(text).not.toContainText(/INFOBOX|NAVBOX|BOOKLIST|UNLICENSED/);
  await expect(page.locator('.article > .fine')).toContainText('Text: Wikipedia, CC BY-SA 4.0');
  await expect(text.locator('p, figure').first()).toHaveJSProperty('tagName', 'P');

  await page.getByRole('button', { name: 'Text size' }).click();
  await page.getByRole('radio', { name: 'Largest' }).check({ force: true });
  await page.getByRole('button', { name: 'Done' }).click();
  await expect(page.locator('.reader')).toHaveClass(/size-4/);

  await page.getByRole('navigation', { name: 'Sections' }).getByRole('button', { name: 'History' }).click();
  await expect(page.getByRole('heading', { name: 'History', level: 2 })).toBeInViewport();

  // A link opens here, and Back returns to this article and then to the same card.
  await page.getByRole('link', { name: 'another' }).click();
  await expect(page.getByRole('heading', { level: 1 })).toHaveText('Article 41');
  await page.getByRole('button', { name: 'Back' }).click();
  await expect(page.getByRole('heading', { level: 1 })).not.toHaveText('Article 41');
  await page.getByRole('button', { name: 'Back' }).click();
  await expect(page.locator(`#card-${ids[0]}`)).toBeInViewport();
  expect(await page.evaluate(() => (window as unknown as { __xss?: number }).__xss)).toBeUndefined();
});

test('save from the reader, and time spent counts as reading', async ({ page, reader }) => {
  expect(reader.email).toBeTruthy();
  const [first] = await cardIds(page);
  await slot(page, first).getByRole('link', { name: 'Read' }).click();
  await page.getByRole('button', { name: 'Save' }).click();
  await expect(toast(page)).toContainText('Saved');
  await page.waitForTimeout(2500);
  await page.getByRole('button', { name: 'Back' }).click();
  await expect(slot(page, first).getByRole('button', { name: 'Saved' })).toBeVisible();
  await expect.poll(async () => (await getJson(page, '/api/me/saved')).items[0]?.state.readMs).toBeGreaterThan(1000);
});

test('holding a link deals it as the next card', async ({ page, reader }) => {
  expect(reader.email).toBeTruthy();
  const [first] = await cardIds(page);
  await slot(page, first).getByRole('link', { name: 'Read' }).click();
  await page.getByRole('link', { name: 'another' }).click({ delay: 700 });
  await expect(page.getByRole('heading', { level: 1 })).not.toHaveText('Article 41');
  await page.getByRole('group', { name: 'Link: Article 41' }).getByRole('button', { name: 'Next card' }).click();
  await expect(toast(page)).toContainText('Article 41 is your next card');
  await page.getByRole('button', { name: 'Back' }).click();
  await expect(cards(page).nth(1)).toHaveAttribute('data-article-id', '41');
  await expect(cards(page).nth(1)).toContainText('You asked for this one');
});

test('an article that does not exist', async ({ page, reader, errors }) => {
  expect(reader.email).toBeTruthy();
  errors.expected.push(/404/);
  await page.goto('/#article/No%20such%20page');
  await expect(page.getByRole('heading', { name: 'No such article' })).toBeVisible();
});
