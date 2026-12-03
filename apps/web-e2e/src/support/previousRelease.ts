import { Page } from '@playwright/test';
import demoData from '../../../web/src/assets/demo.json';
import hashVersions from '../../../web/src/app/providers/storage/schemaHashVersions.json';

/**
 * Puts the demo records into the browser the way the previous release
 * (RxDB 13) stored them, so the storage update can be tested without that
 * release: one Dexie database per collection for an unencrypted user, one
 * AES-GCM file (sylviejs: salt 16, IV 12, PBKDF2-SHA256 250k) for an
 * encrypted one.
 */
type Collection = {
  name: string;
  version: number;
  docs: Record<string, unknown>[];
};

const versions = hashVersions as Record<string, Record<string, number>>;
export const demoCollections: Collection[] = demoData.collections.map((c) => ({
  name: c.name,
  version: versions[c.name][c.schemaHash],
  docs: c.docs as Record<string, unknown>[],
}));
export const demoDocumentCount = demoCollections.reduce(
  (n, c) => n + c.docs.length,
  0,
);

/** Opens a blank page on the app's origin, so storage can be prepared before the app first runs. */
export async function openBlankPage(page: Page) {
  await page.route('**/__blank', (route) =>
    route.fulfill({
      contentType: 'text/html',
      body: '<!doctype html><title>blank</title>',
    }),
  );
  await page.goto('https://localhost:4200/__blank');
}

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
          for (const row of rows) tx.objectStore('docs').put(row);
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
    for (const c of collections) {
      await put(
        `rxdb-dexie-mere_db--${c.version}--${c.name}`,
        c.docs.map((doc) => ({ ...doc, ...meta })),
      );
    }
    await put(
      'rxdb-dexie-mere_db--0--_rxdb_internal',
      collections.map((c) => ({
        id: `collection|${c.name}-${c.version}`,
        key: `${c.name}-${c.version}`,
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
      const loki = {
        collections: [
          ...collections.map((c) => ({
            name: `${c.name}-${c.version}`,
            data: c.docs.map((doc, i) => ({
              ...doc,
              _deleted: false,
              $loki: i + 1,
              meta: {},
            })),
          })),
          {
            name: '_rxdb_internal-0',
            data: collections.map((c) => ({
              key: `${c.name}-${c.version}`,
              context: 'collection',
            })),
          },
        ],
      };
      const salt = crypto.getRandomValues(new Uint8Array(16));
      const iv = crypto.getRandomValues(new Uint8Array(12));
      const base = await crypto.subtle.importKey(
        'raw',
        new TextEncoder().encode(password),
        'PBKDF2',
        false,
        ['deriveKey'],
      );
      const key = await crypto.subtle.deriveKey(
        { name: 'PBKDF2', salt, iterations: 250_000, hash: 'SHA-256' },
        base,
        { name: 'AES-GCM', length: 256 },
        false,
        ['encrypt'],
      );
      const sealed = new Uint8Array(
        await crypto.subtle.encrypt(
          { name: 'AES-GCM', iv },
          key,
          new TextEncoder().encode(JSON.stringify(loki)),
        ),
      );
      const bytes = new Uint8Array(28 + sealed.length);
      bytes.set(salt);
      bytes.set(iv, 16);
      bytes.set(sealed, 28);
      let binary = '';
      for (let i = 0; i < bytes.length; i += 0x8000) {
        binary += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
      }
      const val = btoa(binary).replace(/\+/g, '_').replace(/\//g, '-');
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
            val,
          });
          tx.oncomplete = () => {
            open.result.close();
            resolve();
          };
        };
      });
      // The previous release kept its settings under this key.
      localStorage.setItem(
        'config',
        JSON.stringify({ use_encrypted_database: true }),
      );
    },
    { collections: demoCollections, password },
  );
}

export const databaseNames = (page: Page) =>
  page.evaluate(async () =>
    (await indexedDB.databases()).map((d) => d.name ?? ''),
  );

/** How many records the previous release's unencrypted databases hold. */
export async function countPreviousReleaseRecords(page: Page): Promise<number> {
  return page.evaluate(async () => {
    const names = (await indexedDB.databases())
      .map((d) => d.name ?? '')
      .filter(
        (n) =>
          n.startsWith('rxdb-dexie-mere_db--') && !n.endsWith('_rxdb_internal'),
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
