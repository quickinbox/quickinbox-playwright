import { test, expect } from '@quickinbox/playwright';

test('sign up with the code from the email', async ({ page, inbox }) => {
  // inbox.address is a new, real address for this test only.
  await page.goto('/');
  await page.getByLabel('Email').fill(inbox.address);
  await page.getByLabel('Password').fill('correct-horse-battery');
  await page.getByRole('button', { name: 'Create account' }).click();
  await expect(page.getByRole('heading', { name: 'Check your email' })).toBeVisible();

  // Waits for the email, then finds the one-time code in it.
  const code = await inbox.waitForCode();

  await page.getByLabel('Verification code').fill(code);
  await page.getByRole('button', { name: 'Verify' }).click();
  await expect(page.getByRole('heading', { name: 'Welcome to Acme' })).toBeVisible();
});

test('confirm the email with the link, and check the email itself', async ({ page, inbox }) => {
  await page.goto('/');
  await page.getByLabel('Email').fill(inbox.address);
  await page.getByLabel('Password').fill('correct-horse-battery');
  await page.getByRole('button', { name: 'Create account' }).click();

  const email = await inbox.waitForEmail({ subject: 'Confirm your Acme account' });
  expect(email.text).toContain('expires in 10 minutes');
  expect(email.html).toContain('Confirm my email');

  // The confirmation link, not the "Unsubscribe" one.
  await page.goto(email.getLink());
  await expect(page.getByRole('heading', { name: 'Email confirmed' })).toBeVisible();
});
