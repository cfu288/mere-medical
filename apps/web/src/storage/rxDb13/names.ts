// RxDB 17 cannot open RxDB 13 data, so Mere has to find, read and delete it in
// IndexedDB directly. RxDB 13 kept one database per collection and schema
// version, or one encrypted file in IDBCatalog.

import { deleteIdb, idbExists, openExistingIdb, awaitRequest } from '../idb';

export const RXDB13_DATABASE_NAME = 'mere_db';
export const rxDb13DexieIdb = (collection: string, version: number) =>
  `rxdb-dexie-${RXDB13_DATABASE_NAME}--${version}--${collection}`;
export const RXDB13_DEXIE_INTERNAL_IDB = rxDb13DexieIdb('_rxdb_internal', 0);
const LOKI_CATALOG_IDB = 'IDBCatalog';
const LOKI_STORE = 'IDBAKV';
const LOKI_FILE_KEY = `sylvie,${RXDB13_DATABASE_NAME}.db`;
const LOKI_FILE_KEY_INDEX = 'appkey';
const LOKI_SIGNATURE_LENGTH = 64;

export const RXDB13_DOCS_STORE = 'docs';
export const RXDB13_DELETED_DOCS_STORE = 'deleted-docs';

const RXDB13_COLLECTIONS = [
  'clinical_documents',
  'connection_documents',
  'user_documents',
  'user_preferences',
  'summary_page_preferences',
  'instance_config',
  'vector_storage',
  'uspstf_recommendation_documents',
];
// Twelve exceeds every schema version an RxDB 13 release used (max 6).
const MAX_RXDB13_VERSION = 12;

async function readLokiIndex<T>(
  read: (index: IDBIndex) => IDBRequest<T>,
): Promise<T | undefined> {
  const db = await openExistingIdb(LOKI_CATALOG_IDB);
  if (!db) {
    return undefined;
  }
  try {
    if (!db.objectStoreNames.contains(LOKI_STORE)) {
      return undefined;
    }
    return await awaitRequest(
      read(
        db
          .transaction(LOKI_STORE)
          .objectStore(LOKI_STORE)
          .index(LOKI_FILE_KEY_INDEX),
      ),
    );
  } finally {
    db.close();
  }
}

export async function rxDb13LokiFile(): Promise<string | undefined> {
  return (
    await readLokiIndex<{ val: string }>((index) => index.get(LOKI_FILE_KEY))
  )?.val;
}

export async function rxDb13LokiFileExists(): Promise<boolean> {
  return (
    (await readLokiIndex((index) => index.getKey(LOKI_FILE_KEY))) !== undefined
  );
}

/**
 * Returns a short string that changes each time RxDB 13 saves its encrypted
 * file, so Mere can detect a later save.
 */
export const rxDb13LokiSignatureOf = (file: string) =>
  // Joining the characters into a new string keeps the browser from holding the
  // whole file in memory.
  `${file.length}:${Array.from(file.slice(0, LOKI_SIGNATURE_LENGTH)).join('')}`;

export async function rxDb13LokiSignature(): Promise<string | undefined> {
  const file = await rxDb13LokiFile();
  return file && rxDb13LokiSignatureOf(file);
}

export async function deleteRxDb13LokiFile(): Promise<void> {
  if (!(await rxDb13LokiFileExists())) {
    return;
  }
  const db = await openExistingIdb(LOKI_CATALOG_IDB);
  if (!db) {
    return;
  }
  try {
    const store = db
      .transaction(LOKI_STORE, 'readwrite')
      .objectStore(LOKI_STORE);
    const key = await awaitRequest(
      store.index(LOKI_FILE_KEY_INDEX).getKey(LOKI_FILE_KEY),
    );
    if (key !== undefined) {
      await awaitRequest(store.delete(key));
    }
  } finally {
    db.close();
  }
}

/**
 * Lists the unencrypted RxDB 13 databases on the device, so Mere can check
 * them for changes and delete them. RxDB's internal one is included so it does
 * not stay behind, but it holds no user records.
 */
export async function rxDb13PlainDatabases(): Promise<string[]> {
  const candidates: string[] = [];
  for (const collection of RXDB13_COLLECTIONS) {
    for (let version = 0; version <= MAX_RXDB13_VERSION; version++) {
      candidates.push(rxDb13DexieIdb(collection, version));
    }
  }
  candidates.push(RXDB13_DEXIE_INTERNAL_IDB);
  const listed = await indexedDB.databases?.().catch(() => undefined);
  if (listed) {
    const names = new Set(listed.map((database) => database.name));
    return candidates.filter((name) => names.has(name));
  }
  const exists = await Promise.all(candidates.map(idbExists));
  return candidates.filter((_, index) => exists[index]);
}

export async function rxDb13PlainHasRecords(): Promise<boolean> {
  for (const name of await rxDb13PlainDatabases()) {
    if (name === RXDB13_DEXIE_INTERNAL_IDB) {
      continue;
    }
    let db: IDBDatabase | undefined;
    try {
      db = await openExistingIdb(name);
    } catch (e) {
      console.error(e);
      // A database that fails to open might have records.
      return true;
    }
    if (!db) {
      continue;
    }
    try {
      for (const store of [RXDB13_DOCS_STORE, RXDB13_DELETED_DOCS_STORE]) {
        if (!db.objectStoreNames.contains(store)) {
          continue;
        }
        const count = await awaitRequest(
          db.transaction(store).objectStore(store).count(),
        );
        if (count > 0) {
          return true;
        }
      }
    } finally {
      db.close();
    }
  }
  return false;
}

export async function deleteRxDb13Plain(): Promise<void> {
  for (const name of await rxDb13PlainDatabases()) {
    await deleteIdb(name);
  }
}
