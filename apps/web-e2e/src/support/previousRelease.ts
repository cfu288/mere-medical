// Recreates RxDB 13 databases for update tests because the previous release is not in this build.

import { Page } from '@playwright/test';
import demoData from '../../../web/src/assets/demo.json';
import hashVersions from '../../../web/src/storage/schemaHashVersions.json';

type Collection = {
  name: string;
  version: number;
  docs: Record<string, unknown>[];
};

const versions = hashVersions as Record<string, Record<string, number>>;
/** RxDB 13 put the schema version in its database and collection names. */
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

/** Loading the app directly would run the update before seeding. */
export async function openBlankPage(page: Page) {
  await page.route('**/__blank', (route) =>
    route.fulfill({
      contentType: 'text/html',
      body: '<!doctype html><title>blank</title>',
    }),
  );
  await page.goto('https://localhost:4200/__blank');
}

/** Call before opening the app, because opening the app starts the update. */
export async function seedUnencryptedPreviousRelease(page: Page) {
  await openBlankPage(page);
  await page.evaluate(async (collections) => {
    const put = (name: string, rows: unknown[]) =>
      new Promise<void>((resolve, reject) => {
        const open = indexedDB.open(name, 1);
        open.onupgradeneeded = () =>
          open.result.createObjectStore('docs', { keyPath: 'id' });
        open.onerror = () => reject(open.error);
        open.onsuccess = () => {
          const tx = open.result.transaction('docs', 'readwrite');
          for (const row of rows) {
            tx.objectStore('docs').put(row);
          }
          tx.oncomplete = () => {
            open.result.close();
            resolve();
          };
          tx.onerror = () => reject(tx.error);
        };
      });
    const meta = {
      _deleted: false,
      _rev: '1-previous',
      _meta: { lwt: 1 },
      _attachments: {},
    };
    for (const collection of collections) {
      await put(
        `rxdb-dexie-mere_db--${collection.version}--${collection.name}`,
        collection.docs.map((doc) => ({ ...doc, ...meta })),
      );
    }
    await put(
      'rxdb-dexie-mere_db--0--_rxdb_internal',
      collections.map((collection) => ({
        id: `collection|${collection.name}-${collection.version}`,
        key: `${collection.name}-${collection.version}`,
        context: 'collection',
        ...meta,
      })),
    );
  }, demoCollections);
}

export async function seedEncryptedPreviousRelease(
  page: Page,
  password: string,
) {
  await openBlankPage(page);
  await page.evaluate(
    async ({ collections, password }) => {
      const lokiDatabase = {
        collections: [
          ...collections.map((collection) => ({
            name: `${collection.name}-${collection.version}`,
            data: collection.docs.map((doc, index) => ({
              ...doc,
              _deleted: false,
              $loki: index + 1,
              meta: {},
            })),
          })),
          {
            name: '_rxdb_internal-0',
            data: collections.map((collection) => ({
              key: `${collection.name}-${collection.version}`,
              context: 'collection',
            })),
          },
        ],
      };
      const salt = crypto.getRandomValues(new Uint8Array(16));
      const iv = crypto.getRandomValues(new Uint8Array(12));
      const passwordMaterial = await crypto.subtle.importKey(
        'raw',
        new TextEncoder().encode(password),
        'PBKDF2',
        false,
        ['deriveKey'],
      );
      const key = await crypto.subtle.deriveKey(
        { name: 'PBKDF2', salt, iterations: 250_000, hash: 'SHA-256' },
        passwordMaterial,
        { name: 'AES-GCM', length: 256 },
        false,
        ['encrypt'],
      );
      const ciphertext = new Uint8Array(
        await crypto.subtle.encrypt(
          { name: 'AES-GCM', iv },
          key,
          new TextEncoder().encode(JSON.stringify(lokiDatabase)),
        ),
      );
      const bytes = new Uint8Array(salt.length + iv.length + ciphertext.length);
      bytes.set(salt);
      bytes.set(iv, salt.length);
      bytes.set(ciphertext, salt.length + iv.length);
      let binary = '';
      for (const byte of bytes) {
        binary += String.fromCharCode(byte);
      }
      const encodedFile = btoa(binary).replace(/\+/g, '_').replace(/\//g, '-');
      await new Promise<void>((resolve, reject) => {
        const open = indexedDB.open('IDBCatalog', 1);
        open.onupgradeneeded = () =>
          open.result
            .createObjectStore('IDBAKV', { keyPath: 'id', autoIncrement: true })
            .createIndex('appkey', 'appkey');
        open.onerror = () => reject(open.error);
        open.onsuccess = () => {
          const tx = open.result.transaction('IDBAKV', 'readwrite');
          tx.objectStore('IDBAKV').put({
            app: 'sylvie',
            key: 'mere_db.db',
            appkey: 'sylvie,mere_db.db',
            val: encodedFile,
          });
          tx.oncomplete = () => {
            open.result.close();
            resolve();
          };
        };
      });
      localStorage.setItem(
        'config',
        JSON.stringify({ use_encrypted_database: true }),
      );
    },
    { collections: demoCollections, password },
  );
}

/** Open the app's address first; a browser only lists databases for the current origin. */
export const databaseNames = (page: Page) =>
  page.evaluate(async () =>
    (await indexedDB.databases()).map((database) => database.name ?? ''),
  );

/** The app reads only the new database, so it cannot show this count. */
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
