/* eslint-disable @typescript-eslint/no-explicit-any */
// RxDB 13 is no longer installed, so tests cannot use it to create fixtures.

import { awaitRequest } from '../storage/idb';
import { encodeRxDb13File } from './encodeRxDb13File';
import { rxDb13DexieIdb } from '../storage/rxDb13/rxDb13Databases';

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
 * Pass `listed = false` to omit the collection from `_rxdb_internal`, letting
 * tests check that unlisted stores are ignored.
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

export async function rxDb13EncryptedFile(
  password: string,
  collections: Record<string, any[]>,
) {
  await writeStore(
    'IDBCatalog',
    'IDBAKV',
    { keyPath: 'id', autoIncrement: true },
    [
      {
        app: 'sylvie',
        key: 'mere_db.db',
        appkey: 'sylvie,mere_db.db',
        val: await encodeRxDb13File(password, collections),
      },
    ],
    'appkey',
  );
}
