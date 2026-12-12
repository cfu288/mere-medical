/* eslint-disable @typescript-eslint/no-explicit-any */
import { request } from '../app/providers/storage/idb';
import { legacyDexieIdb } from '../app/providers/storage/legacy/names';

/** Builds, in the fake IndexedDB, data shaped as the previous release (RxDB 13) stored it. */

async function putAll(
  name: string,
  store: string,
  options: IDBObjectStoreParameters,
  rows: any[],
  index?: string,
) {
  const open = indexedDB.open(name, 1);
  open.onupgradeneeded = () => {
    const os = open.result.createObjectStore(store, options);
    if (index) os.createIndex(index, index);
    // RxDB 13 indexes every document by its last write time.
    if (store === 'docs') os.createIndex('[_meta.lwt+id]', ['_meta.lwt', 'id']);
  };
  const db = await request(open);
  const tx = db.transaction(store, 'readwrite');
  for (const row of rows) tx.objectStore(store).put(row);
  await new Promise((resolve) => (tx.oncomplete = resolve));
  db.close();
}

/** An unencrypted collection at a schema version, and its listing in RxDB 13's internal store. */
export async function legacyPlainCollection(
  collection: string,
  version: number,
  docs: any[],
  listed = true,
) {
  await putAll(
    legacyDexieIdb(collection, version),
    'docs',
    { keyPath: 'id' },
    docs,
  );
  await putAll(
    legacyDexieIdb('_rxdb_internal', 0),
    'docs',
    { keyPath: 'id' },
    listed
      ? [
          {
            id: `collection|${collection}-${version}`,
            key: `${collection}-${version}`,
            context: 'collection',
          },
        ]
      : [],
  );
}

/** The encrypted LokiJS file as sylviejs wrote it: base64(salt 16 | iv 12 | AES-GCM), PBKDF2-SHA256 250k. */
export async function legacyEncryptedFile(
  password: string,
  collections: Record<string, any[]>,
) {
  const loki = {
    collections: [
      ...Object.entries(collections).map(([name, data]) => ({
        name,
        data: data.map((d, i) => ({ ...d, $loki: i + 1, meta: {} })),
      })),
      {
        name: '_rxdb_internal-0',
        data: Object.keys(collections).map((key) => ({
          key,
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
  const bytes = new Uint8Array([...salt, ...iv, ...sealed]);
  const val = btoa(String.fromCharCode(...bytes))
    .replace(/\+/g, '_')
    .replace(/\//g, '-');
  await putAll(
    'IDBCatalog',
    'IDBAKV',
    { keyPath: 'id', autoIncrement: true },
    [{ app: 'sylvie', key: 'mere_db.db', appkey: 'sylvie,mere_db.db', val }],
    'appkey',
  );
}
