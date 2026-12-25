import { asVisitor, cards, expect, getJson, PASSWORD, signIn, test, toast } from './helpers';

const CLOSED = `http://localhost:${process.env.E2E_CLOSED_PORT || 3193}`;
const INVITE = `http://localhost:${process.env.E2E_INVITE_PORT || 3194}`;

test('sign up, first run, feed, sign out and back in', async ({ page }) => {
  await asVisitor(page);
  const email = `new-${crypto.randomUUID()}@example.com`;
  await page.goto('/');
  await page.getByRole('link', { name: 'Create account' }).click();
  await expect(page.getByRole('heading', { name: 'Come on in' })).toBeVisible();
  await expect(page.getByLabel('Invite code')).toHaveCount(0);

  const create = page.getByRole('button', { name: 'Create account' });
  await page.getByLabel(/Your name/).fill('Ada Example');
  await page.getByLabel('Email').fill(email);
  await page.getByLabel('Password').fill('short');
  await expect(page.getByText('Too short: 3 more to go')).toBeVisible();
  await expect(create).toBeDisabled();
  await page.getByLabel('Password').fill(PASSWORD);
  await create.click();

  // First run. A pick starts stocking at once.
  await expect(page.getByRole('heading', { name: 'What should we stock for you?' })).toBeVisible();
  await expect(page.getByRole('button', { name: 'Pick a topic to start' })).toBeDisabled();
  await page.getByRole('button', { name: 'Physics', exact: true }).click();
  await expect(page.getByRole('button', { name: 'Physics', exact: true })).toHaveAttribute('aria-pressed', 'true');
  await page.getByRole('searchbox', { name: 'Search any topic' }).fill('roman');
  await page.getByRole('button', { name: 'Add Roman law', exact: true }).click();
  await expect(page.getByRole('button', { name: 'Roman law', exact: true })).toHaveAttribute('aria-pressed', 'true');
  // A second press takes a pick back.
  await page.getByRole('button', { name: 'Space', exact: true }).click();
  await page.getByRole('button', { name: 'Space', exact: true }).click();
  await expect(page.getByRole('button', { name: 'Space', exact: true })).toHaveAttribute('aria-pressed', 'false');
  await page.getByRole('button', { name: /^Start with \d+ cards$/ }).click({ timeout: 20_000 });
  await expect(cards(page).first()).toBeVisible({ timeout: 20_000 });
  expect((await getJson(page, '/api/decks')).decks.map(({ label }: { label: string }) => label).sort()).toEqual(['Physics', 'Roman law']);

  await page.goto('/#/account');
  await expect(page.locator('.who')).toContainText('Ada Example');
  await expect(page.getByRole('link', { name: 'Xikipedia by rebane2001' })).toHaveAttribute('href', 'https://github.com/rebane2001/xikipedia');
  await page.getByRole('button', { name: 'Sign out', exact: true }).click();
  await signIn(page, email);
  await expect(cards(page).first()).toBeVisible();
});

test('refusals at sign-up say what to do', async ({ page, errors }) => {
  errors.expected.push(/409|429/);
  await asVisitor(page);
  await page.goto('/#/signup');
  // An address reserved for admins answers like any address in use.
  await page.getByLabel('Email').fill('admin@example.com');
  await page.getByLabel('Password').fill(PASSWORD);
  const create = page.getByRole('button', { name: 'Create account' });
  await create.click();
  await expect(page.getByText('That email already has an account. Sign in instead.')).toBeVisible();
  await expect(page.getByLabel('Email')).toHaveAttribute('aria-invalid', 'true');
  // The limit is 10 tries an hour.
  for (let tries = 1; tries < 11; tries += 1) {
    const answer = page.waitForResponse('**/api/auth/register');
    await create.click();
    if ((await answer).status() === 429) break;
    await expect(create).toBeEnabled();
  }
  await expect(page.getByRole('alert')).toContainText(/Too many sign-ups right now\. Wait .*(minute|hour)/);
});

test('a wrong password says so', async ({ page, errors }) => {
  errors.expected.push(/401/);
  await asVisitor(page);
  await page.goto('/');
  await signIn(page, 'nobody@example.com');
  await expect(page.getByRole('alert')).toBeVisible();
  await expect(page.getByRole('button', { name: 'Sign in' })).toBeEnabled();
});

test('closed registration hides sign-up and explains itself', async ({ page }) => {
  await page.goto(CLOSED);
  await expect(page.getByText('Sign-ups are closed')).toBeVisible();
  await expect(page.getByRole('link', { name: 'Create account' })).toHaveCount(0);
  await expect(page.getByRole('button', { name: 'Sign in' })).toBeVisible();
  // An old link to the form gets the same answer.
  await page.goto(`${CLOSED}/#/signup`);
  await expect(page.getByRole('heading', { name: 'Sign-ups are closed' })).toBeVisible();
  await expect(page.getByLabel('Password')).toHaveCount(0);
});

test('invite mode: an admin makes a code and it works once', async ({ page, errors }) => {
  errors.expected.push(/403/);
  await asVisitor(page);
  await page.goto(INVITE);
  await signIn(page, 'admin@example.com');
  await expect(page.getByRole('heading', { name: 'What should we stock for you?' })).toBeVisible();
  await page.goto(`${INVITE}/#/admin`);
  await page.getByRole('button', { name: 'New invite code' }).click();
  const code = await page.getByLabel('New invite code').inputValue();
  await expect(page.getByText(/^Unused · until/)).toBeVisible();

  const join = async (email: string) => {
    await page.goto('about:blank');
    await page.context().clearCookies();
    await page.goto(`${INVITE}/#/signup`);
    await page.getByLabel('Invite code').fill(code);
    await page.getByLabel('Email').fill(email);
    await page.getByLabel('Password').fill(PASSWORD);
    await page.getByRole('button', { name: 'Create account' }).click();
  };
  await join('invited@example.com');
  await expect(page.getByRole('heading', { name: 'What should we stock for you?' })).toBeVisible();
  await join('second@example.com');
  await expect(page.getByText(/That code doesn't work/)).toBeVisible();
});

test('a reset link sets a new password once', async ({ page, reader, errors, browser }) => {
  errors.expected.push(/401|403/); // The reset ends the session this page still had.
  // The admin makes the link in the app.
  const admin = await (await browser.newContext()).newPage();
  await admin.goto('/#/welcome');
  await signIn(admin, 'admin@example.com');
  await expect(admin.getByRole('heading', { name: 'What should we stock for you?' }).or(cards(admin).first())).toBeVisible();
  await admin.goto('/#/admin');
  await admin.getByRole('button', { name: `Reset link for ${reader.email}` }).click();
  await admin.getByRole('button', { name: 'Make a link' }).click();
  const url = await admin.getByLabel('Reset link', { exact: true }).inputValue();
  await admin.context().close();

  await page.goto(url);
  await page.getByLabel('New password').fill('another-password');
  await page.getByRole('button', { name: 'Set password' }).click();
  await expect(toast(page)).toContainText('Password changed');
  await page.getByLabel('Email').fill(reader.email);
  await page.getByLabel('Password').fill('another-password');
  await page.getByRole('button', { name: 'Sign in' }).click();
  await expect(cards(page).first()).toBeVisible();

  await page.goto(url);
  await page.getByLabel('New password').fill('third-password');
  await page.getByRole('button', { name: 'Set password' }).click();
  await expect(page.locator('.error-text')).toContainText('not valid any more');
});
