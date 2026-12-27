/* eslint-disable @typescript-eslint/no-explicit-any */
// Builds test fixtures that match the IndexedDB data left by the previous
// Mere release (RxDB 13), in plain or password-protected form. Because RxDB 13
// is no longer installed, these helpers write the raw databases by hand so
// unit tests can verify that Mere reads and migrates them without losing data.

import { request } from '../storage/idb';
import { legacyDexieIdb } from '../storage/legacy/names';

async function putAll(
  name: string,
  store: string,
  options: IDBObjectStoreParameters,
  rows: any[],
  index?: string,
) {
  const open = indexedDB.open(name, 1);
  open.onupgradeneeded = () => {
    const objectStore = open.result.createObjectStore(store, options);
    if (index) objectStore.createIndex(index, index);
    if (store === 'docs')
      objectStore.createIndex('[_meta.lwt+id]', ['_meta.lwt', 'id']);
  };
  const db = await request(open);
  const tx = db.transaction(store, 'readwrite');
  for (const row of rows) tx.objectStore(store).put(row);
  await new Promise((resolve) => (tx.oncomplete = resolve));
  db.close();
}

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

export async function legacyEncryptedFile(
  password: string,
  collections: Record<string, any[]>,
) {
  const loki = {
    collections: [
      ...Object.entries(collections).map(([name, data]) => ({
        name,
        data: data.map((doc, position) => ({
          ...doc,
          $loki: position + 1,
          meta: {},
        })),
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
  const sealed = new Uint8Array(
    await crypto.subtle.encrypt(
      { name: 'AES-GCM', iv },
      key,
      new TextEncoder().encode(JSON.stringify(loki)),
    ),
  );
  const bytes = new Uint8Array([...salt, ...iv, ...sealed]);
  const file = btoa(String.fromCharCode(...bytes))
    .replace(/\+/g, '_')
    .replace(/\//g, '-');
  await putAll(
    'IDBCatalog',
    'IDBAKV',
    { keyPath: 'id', autoIncrement: true },
    [
      {
        app: 'sylvie',
        key: 'mere_db.db',
        appkey: 'sylvie,mere_db.db',
        val: file,
      },
    ],
    'appkey',
  );
}
