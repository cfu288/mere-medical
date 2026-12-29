import { expect, Page } from '@playwright/test';

/**
 * Opens a tab with its navigation link.
 * A page load asks for the password again when encryption is on.
 */
export async function openTab(
  page: Page,
  name: 'Timeline' | 'Settings' | 'Connections',
) {
  // The navigation bar can drop clicks while mounting after a load.
  await expect(async () => {
    await page.getByRole('link', { name, exact: true }).first().click();
    await expect(page).toHaveURL(new RegExp(`/${name.toLowerCase()}`), {
      timeout: 2_000,
    });
  }).toPass({ timeout: 60_000 });
}

/** Opens the timeline and checks that it shows the imported demo records. */
export async function expectDemoRecordsOnTimeline(page: Page) {
  await openTab(page, 'Timeline');
  await expect(page.getByText('Welcome back Daniel!')).toBeVisible({
    timeout: 90_000,
  });
  await expect(
    page.getByText('Cedar Grove Family Practice').first(),
  ).toBeVisible({ timeout: 60_000 });
}
