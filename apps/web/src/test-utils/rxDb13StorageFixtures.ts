/* eslint-disable @typescript-eslint/no-explicit-any */
// RxDB 13 is no longer installed, so tests cannot use it to create old data.
// These helpers write the same databases directly, both unencrypted and
// password-protected.

import { awaitRequest } from '../storage/idb';
import { rxDb13DexieIdb } from '../storage/rxDb13/names';

async function writeStore(
  name: string,
  store: string,
  options: IDBObjectStoreParameters,
  rows: any[],
  index?: string,
) {
  const open = indexedDB.open(name, 1);
  open.onupgradeneeded = () => {
    const objectStore = open.result.createObjectStore(store, options);
    if (index) {
      objectStore.createIndex(index, index);
    }
    if (store === 'docs') {
      objectStore.createIndex('[_meta.lwt+id]', ['_meta.lwt', 'id']);
    }
  };
  const db = await awaitRequest(open);
  const tx = db.transaction(store, 'readwrite');
  for (const row of rows) {
    tx.objectStore(store).put(row);
  }
  await new Promise((resolve) => (tx.oncomplete = resolve));
  db.close();
}

/**
 * Writes one unencrypted RxDB 13 collection for a test to copy. Pass `listed`
 * as `false` for a leftover collection that RxDB 13 no longer used, to check
 * that its removed records do not come back.
 */
export async function rxDb13PlainCollection(
  collection: string,
  version: number,
  docs: any[],
  listed = true,
) {
  await writeStore(
    rxDb13DexieIdb(collection, version),
    'docs',
    { keyPath: 'id' },
    docs,
  );
  await writeStore(
    rxDb13DexieIdb('_rxdb_internal', 0),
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

/**
 * Writes a password-protected RxDB 13 file for a test to copy. Name each
 * collection with its schema version, such as `user_documents-0`, because the
 * copy finds collections by that name.
 */
export async function rxDb13EncryptedFile(
  password: string,
  collections: Record<string, any[]>,
) {
  const lokiDatabase = {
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
  const ciphertext = new Uint8Array(
    await crypto.subtle.encrypt(
      { name: 'AES-GCM', iv },
      key,
      new TextEncoder().encode(JSON.stringify(lokiDatabase)),
    ),
  );
  const bytes = new Uint8Array([...salt, ...iv, ...ciphertext]);
  const encodedFile = btoa(String.fromCharCode(...bytes))
    .replace(/\+/g, '_')
    .replace(/\//g, '-');
  await writeStore(
    'IDBCatalog',
    'IDBAKV',
    { keyPath: 'id', autoIncrement: true },
    [
      {
        app: 'sylvie',
        key: 'mere_db.db',
        appkey: 'sylvie,mere_db.db',
        val: encodedFile,
      },
    ],
    'appkey',
  );
}
