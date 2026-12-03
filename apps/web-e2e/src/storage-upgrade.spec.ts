import { expect, Page, test } from '@playwright/test';
import { readFile } from 'fs/promises';
import {
  countPreviousReleaseRecords,
  databaseNames,
  demoCollections,
  demoDocumentCount,
  openBlankPage,
  seedEncryptedPreviousRelease,
  seedUnencryptedPreviousRelease,
} from './support/previousRelease';

test.use({ ignoreHTTPSErrors: true });

const APP = 'https://localhost:4200';
const password = 'e2e-password-123';
const ENCRYPTED_ROWS = 'mere_db_v2_encrypted-rows';

async function skipTutorial(page: Page) {
  await page
    .getByText('Skip Tutorial')
    .click({ timeout: 5_000 })
    .catch(() => undefined);
}

async function openTab(
  page: Page,
  name: 'Timeline' | 'Settings' | 'Connections',
) {
  // a click in the moment the navigation bar mounts after a page load can be lost
  await expect(async () => {
    await page.getByRole('link', { name, exact: true }).first().click();
    await expect(page).toHaveURL(new RegExp(`/${name.toLowerCase()}`), {
      timeout: 2_000,
    });
  }).toPass({ timeout: 60_000 });
}

async function unlock(page: Page, withPassword = password) {
  await expect(page.getByText('Enter your encryption password')).toBeVisible({
    timeout: 60_000,
  });
  await page.locator('input#password').fill(withPassword);
  await page.keyboard.press('Enter');
}

async function expectDemoRecordsOnTimeline(page: Page) {
  await openTab(page, 'Timeline');
  await expect(page.getByText('Welcome back Daniel!')).toBeVisible({
    timeout: 90_000,
  });
  await expect(
    page.getByText('Cedar Grove Family Practice').first(),
  ).toBeVisible({
    timeout: 60_000,
  });
}

/** Exports through Settings and returns the documents by collection and id. */
async function exportedDocuments(page: Page) {
  await openTab(page, 'Settings');
  await page.getByRole('button', { name: 'Start Export' }).click();
  const link = page.locator('#downloadLink');
  await expect(link).toBeVisible({ timeout: 60_000 });
  const [download] = await Promise.all([
    page.waitForEvent('download'),
    link.click(),
  ]);
  const file = await download.path();
  const dump = JSON.parse(await readFile(file, 'utf8'));
  const byCollection = new Map<string, Map<string, Record<string, unknown>>>();
  for (const collection of dump.collections) {
    byCollection.set(
      collection.name,
      new Map(
        collection.docs.map((doc: Record<string, unknown>) => [doc['id'], doc]),
      ),
    );
  }
  return byCollection;
}

/** Every document the previous release held must be in the export, with every field it had. */
async function expectNothingLost(page: Page) {
  const exported = await exportedDocuments(page);
  for (const collection of demoCollections) {
    const docs = exported.get(collection.name);
    expect(docs?.size, collection.name).toBe(collection.docs.length);
    for (const doc of collection.docs) {
      // RxDB's own fields are rewritten by any copy, and a start updates the sync status of a connection.
      const {
        _rev,
        _meta,
        _deleted,
        _attachments,
        last_sync_attempt,
        last_sync_was_error,
        ...content
      } = doc;
      expect(
        docs?.get(doc['id'] as string),
        `${collection.name} ${doc['id']}`,
      ).toMatchObject(content);
    }
  }
}

test.describe('storage update from the previous release', () => {
  test.skip(
    process.env.E2E_DEMO === 'enabled',
    'demo mode uses in-memory storage, which has nothing to update',
  );

  test("moves an unencrypted user's records, losing nothing and leaving the old copy", async ({
    page,
  }) => {
    await seedUnencryptedPreviousRelease(page);

    await page.goto(`${APP}/timeline`);
    await skipTutorial(page);

    await expectDemoRecordsOnTimeline(page);
    await expectNothingLost(page);
    expect(await countPreviousReleaseRecords(page)).toBe(demoDocumentCount);

    // A second start still shows them.
    await page.reload();
    await expectDemoRecordsOnTimeline(page);
  });

  test("moves an encrypted user's records after the right password only", async ({
    page,
  }) => {
    await seedEncryptedPreviousRelease(page, password);

    await page.goto(`${APP}/timeline`);
    await unlock(page, 'not the password');
    await expect(page.getByText('That password is not correct.')).toBeVisible({
      timeout: 30_000,
    });
    expect(await databaseNames(page)).not.toContain(ENCRYPTED_ROWS);

    await unlock(page);
    await skipTutorial(page);
    await expectDemoRecordsOnTimeline(page);
    await expectNothingLost(page);
    expect(await databaseNames(page)).toEqual(
      expect.arrayContaining([ENCRYPTED_ROWS, 'IDBCatalog']),
    );

    await page.reload();
    await unlock(page);
    await expectDemoRecordsOnTimeline(page);
  });

  test('offers recovery when the update keeps failing, and can try again', async ({
    page,
  }) => {
    await seedUnencryptedPreviousRelease(page);
    // As after two starts that were interrupted while copying.
    await page.evaluate(
      () =>
        new Promise<void>((resolve) => {
          const open = indexedDB.open('mere_app_state', 1);
          open.onupgradeneeded = () => open.result.createObjectStore('state');
          open.onsuccess = () => {
            const tx = open.result.transaction('state', 'readwrite');
            tx.objectStore('state').put(
              { mode: 'plain', phase: 'copying', attempts: 2, cleanup: [] },
              'app',
            );
            tx.oncomplete = () => {
              open.result.close();
              resolve();
            };
          };
        }),
    );

    await page.goto(`${APP}/timeline`);
    await expect(
      page.getByText('The update could not finish on this device'),
    ).toBeVisible({
      timeout: 60_000,
    });
    expect(await countPreviousReleaseRecords(page)).toBe(demoDocumentCount);

    await skipTutorial(page);
    await page.getByRole('button', { name: 'Try again' }).click();
    await expectDemoRecordsOnTimeline(page);
  });

  test('keeps the old copy until the user deletes it in Settings', async ({
    page,
  }) => {
    await seedUnencryptedPreviousRelease(page);
    await page.goto(`${APP}/timeline`);
    await skipTutorial(page);
    await expectDemoRecordsOnTimeline(page);

    await openTab(page, 'Settings');
    await page.getByRole('button', { name: 'Delete old copy' }).click();
    await page.getByRole('button', { name: 'Delete permanently' }).click();
    await expect(page.getByText('Records from before the update')).toBeHidden();

    expect(await countPreviousReleaseRecords(page)).toBe(0);
    await expectDemoRecordsOnTimeline(page);
  });

  test('shows a change made in one tab of an encrypted database in the other', async ({
    context,
    page,
  }) => {
    await seedEncryptedPreviousRelease(page, password);
    await page.goto(`${APP}/timeline`);
    await unlock(page);
    await skipTutorial(page);
    await expectDemoRecordsOnTimeline(page);
    const second = await context.newPage();
    await second.goto(`${APP}/connections`);
    await unlock(second);
    await skipTutorial(second);
    await expect(
      second.getByRole('button', { name: 'Disconnect Source' }),
    ).toHaveCount(5, {
      timeout: 60_000,
    });

    await openTab(page, 'Connections');
    await page
      .getByRole('button', { name: 'Disconnect Source' })
      .first()
      .click();
    await page.getByRole('button', { name: 'Remove' }).click();

    await expect(
      second.getByRole('button', { name: 'Disconnect Source' }),
    ).toHaveCount(4, {
      timeout: 30_000,
    });
  });

  test('refuses a file that is not a backup and keeps the records', async ({
    page,
  }) => {
    await seedUnencryptedPreviousRelease(page);
    await page.goto(`${APP}/timeline`);
    await skipTutorial(page);
    await expectDemoRecordsOnTimeline(page);

    await openTab(page, 'Settings');
    await page.setInputFiles('input[type="file"][accept="application/json"]', {
      name: 'not-a-backup.json',
      mimeType: 'application/json',
      buffer: Buffer.from(JSON.stringify({ hello: 'world' })),
    });
    await expect(page.getByText(/this file is not a Mere backup/)).toBeVisible({
      timeout: 30_000,
    });

    await page.reload();
    await expectDemoRecordsOnTimeline(page);
  });

  test('starts empty and ready on a device with no earlier data', async ({
    page,
  }) => {
    await openBlankPage(page);
    await page.goto(`${APP}/timeline`);
    await skipTutorial(page);

    await expect(page.getByText('Link your medical records')).toBeVisible({
      timeout: 60_000,
    });
    expect(await databaseNames(page)).toContain('mere_app_state');
  });
});
