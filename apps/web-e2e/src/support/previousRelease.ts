// Recreates RxDB 13 databases for update tests because the previous release is not in this build.

import { Page } from '@playwright/test';
import demoData from '../../../web/src/assets/demo.json';
import { encodeRxDb13File } from '../../../web/src/test-utils/encodeRxDb13File';
import hashVersions from '../../../web/src/storage/schemaHashVersions.json';

type Collection = {
  name: string;
  version: number;
  docs: Record<string, unknown>[];
};

const versions = hashVersions as Record<string, Record<string, number>>;
// RxDB 13 put the schema version in its database and collection names.
export const demoCollections: Collection[] = demoData.collections.map(
  (collection) => ({
    name: collection.name,
    version: versions[collection.name][collection.schemaHash],
    docs: collection.docs as Record<string, unknown>[],
  }),
);
export const demoDocumentCount = demoCollections.reduce(
  (total, collection) => total + collection.docs.length,
  0,
);

/**
 * Opens an empty page on the app's origin without loading the app. Loading the
 * app directly would run the update before seeding.
 *
 * @param page Playwright page to navigate to the blank route.
 */
export async function openBlankPage(page: Page) {
  await page.route('**/__blank', (route) =>
    route.fulfill({
      contentType: 'text/html',
      body: '<!doctype html><title>blank</title>',
    }),
  );
  await page.goto('https://localhost:4200/__blank');
}

async function writeStore(
  page: Page,
  database: string,
  store: string,
  rows: object[],
) {
  await page.evaluate(
    ({ database, store, rows }) =>
      new Promise<void>((resolve, reject) => {
        const open = indexedDB.open(database, 1);
        open.onupgradeneeded = () =>
          open.result
            .createObjectStore(store, { keyPath: 'id' })
            .createIndex('appkey', 'appkey');
        open.onerror = () => reject(open.error);
        open.onsuccess = () => {
          const tx = open.result.transaction(store, 'readwrite');
          for (const row of rows) {
            tx.objectStore(store).put(row);
          }
          tx.oncomplete = () => {
            open.result.close();
            resolve();
          };
          tx.onerror = () => reject(tx.error);
        };
      }),
    { database, store, rows },
  );
}

/**
 * Populates IndexedDB with unencrypted RxDB 13 databases containing the demo
 * records. Call this before opening the app, because opening the app starts
 * the update.
 *
 * @param page Playwright page whose origin storage will be seeded.
 */
export async function seedUnencryptedPreviousRelease(page: Page) {
  await openBlankPage(page);
  const meta = {
    _deleted: false,
    _rev: '1-previous',
    _meta: { lwt: 1 },
    _attachments: {},
  };
  for (const { name, version, docs } of demoCollections) {
    const rows = docs.map((doc) => ({ ...doc, ...meta }));
    await writeStore(
      page,
      `rxdb-dexie-mere_db--${version}--${name}`,
      'docs',
      rows,
    );
  }
  const listedCollections = demoCollections.map(({ name, version }) => ({
    id: `collection|${name}-${version}`,
    key: `${name}-${version}`,
    context: 'collection',
    ...meta,
  }));
  await writeStore(
    page,
    'rxdb-dexie-mere_db--0--_rxdb_internal',
    'docs',
    listedCollections,
  );
}

export async function seedEncryptedPreviousRelease(
  page: Page,
  password: string,
) {
  await openBlankPage(page);
  const collections = Object.fromEntries(
    demoCollections.map(({ name, version, docs }) => [
      `${name}-${version}`,
      docs.map((doc) => ({ ...doc, _deleted: false })),
    ]),
  );
  await writeStore(page, 'IDBCatalog', 'IDBAKV', [
    {
      id: 1,
      app: 'sylvie',
      key: 'mere_db.db',
      appkey: 'sylvie,mere_db.db',
      val: await encodeRxDb13File(password, collections),
    },
  ]);
  await page.evaluate(() =>
    localStorage.setItem(
      'config',
      JSON.stringify({ use_encrypted_database: true }),
    ),
  );
}

/**
 * Lists the names of IndexedDB databases in the browser. Open the app's
 * address first. A browser only lists databases for the current origin.
 *
 * @param page Playwright page already open on the app's origin.
 * @returns Names of all IndexedDB databases for the current origin.
 */
export const databaseNames = (page: Page) =>
  page.evaluate(async () =>
    (await indexedDB.databases()).map((database) => database.name ?? ''),
  );

/**
 * Counts the documents stored in unencrypted RxDB 13 IndexedDB databases,
 * excluding `_rxdb_internal`. The app reads only the new database, so it
 * cannot show this count.
 *
 * @param page Playwright page open on the app's origin.
 * @returns Total number of documents across the RxDB 13 collection databases.
 */
export async function countPreviousReleaseRecords(page: Page): Promise<number> {
  return page.evaluate(async () => {
    const names = (await indexedDB.databases())
      .map((database) => database.name ?? '')
      .filter(
        (name) =>
          name.startsWith('rxdb-dexie-mere_db--') &&
          !name.endsWith('_rxdb_internal'),
      );
    let total = 0;
    for (const name of names) {
      total += await new Promise<number>((resolve, reject) => {
        const open = indexedDB.open(name);
        open.onerror = () => reject(open.error);
        open.onsuccess = () => {
          const count = open.result
            .transaction('docs')
            .objectStore('docs')
            .count();
          count.onsuccess = () => {
            open.result.close();
            resolve(count.result);
          };
        };
      });
    }
    return total;
  });
}
