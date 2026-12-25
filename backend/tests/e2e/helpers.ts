import { expect, type Page, test as base } from '@playwright/test';

export const PASSWORD = 'correct-horse';
const PIXEL = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==', 'base64');
const visitor = () => `10.${[0, 0, 0].map(() => Math.floor(Math.random() * 254) + 1).join('.')}`;

export async function fakePhotos(page: Page) {
  for (const host of ['thumb.wikimedia.org', 'wikimedia.org']) {
    await page.context().route(`https://${host}/**`, (route) => route.fulfill({ contentType: 'image/png', headers: { 'access-control-allow-origin': '*' }, body: PIXEL }));
  }
}

type Fixtures = { errors: { expected: RegExp[] }; topics: string[]; reader: { email: string } };

export const test = base.extend<Fixtures>({
  /** Every test fails on a script error or console error it did not expect. Blocked content (CSP) shows up here too. */
  errors: [async ({ page }, use) => {
    const seen: string[] = [];
    const errors: Fixtures['errors'] = { expected: [] };
    page.on('pageerror', (error) => seen.push(error.message));
    page.on('console', (message) => { if (message.type() === 'error') seen.push(message.text()); });
    await fakePhotos(page);
    await use(errors);
    expect(seen.filter((text) => !errors.expected.some((pattern) => pattern.test(text)))).toEqual([]);
  }, { auto: true }],
  topics: [['starter:physics', 'category:Roman law'], { option: true }],
  /** A new made-up account with stocked decks, already signed in and on the feed. */
  reader: async ({ page, topics }, use) => {
    const email = `reader-${crypto.randomUUID()}@example.com`;
    const joined = await page.request.post('/api/auth/register', { data: { email, password: PASSWORD }, headers: { 'x-test-client': visitor() } });
    expect(joined.status(), await joined.text()).toBeLessThan(300);
    for (const key of topics) expect((await page.request.post('/api/decks', { data: { key } })).ok()).toBe(true);
    await expect.poll(async () => (await getJson(page, '/api/feed/status')).filling, { timeout: 20_000 }).toBe(false);
    await page.goto('/');
    await expect(cards(page).first()).toBeVisible({ timeout: 20_000 });
    await use({ email });
  },
});
export { expect };

export const getJson = async (page: Page, path: string) => (await page.request.get(path)).json();
export const cards = (page: Page) => page.locator('.card[data-article-id]');
export const cardIds = (page: Page) => cards(page).evaluateAll((nodes) => nodes.map((node) => (node as HTMLElement).dataset.articleId!));
export const slot = (page: Page, id: string) => page.locator('.slot', { has: page.locator(`#card-${id}`) });
export const toast = (page: Page) => page.locator('.toast');
/** As one visitor, so a file full of sign-ups does not run into the sign-up limit. */
export const asVisitor = (page: Page) => page.setExtraHTTPHeaders({ 'x-test-client': visitor() });
/** Numbers as shown, with the real minus sign. */
export const number = (text: string) => Number(text.replace('−', '-').replace(/[^\d.-]/g, ''));

export async function signIn(page: Page, email: string) {
  await page.getByLabel('Email').fill(email);
  await page.getByLabel('Password').fill(PASSWORD);
  await page.getByRole('button', { name: 'Sign in' }).click();
}
