import {
  deleteIdb,
  idbExists,
  openExistingIdb,
  awaitRequest,
  awaitTransaction,
  listIdbNames,
} from '../idb';
import type { EncryptionMode } from '../storageState';

const RXDB13_DATABASE_NAME = 'mere_db';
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

// Includes retired RxDB 13 collections (`vector_storage`,
// `uspstf_recommendation_documents`) so they are still detected and deleted.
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
// Highest schema version any RxDB 13 release of Mere had.
const MAX_RXDB13_VERSION = 6;

async function requestFromLokiStore<T>(
  mode: IDBTransactionMode,
  request: (store: IDBObjectStore) => IDBRequest<T>,
): Promise<T | undefined> {
  const db = await openExistingIdb(LOKI_CATALOG_IDB);
  if (!db) {
    return undefined;
  }
  try {
    if (!db.objectStoreNames.contains(LOKI_STORE)) {
      return undefined;
    }
    const tx = db.transaction(LOKI_STORE, mode);
    const [result] = await Promise.all([
      awaitRequest(request(tx.objectStore(LOKI_STORE))),
      awaitTransaction(tx),
    ]);
    return result;
  } finally {
    db.close();
  }
}

const rxDb13LokiKey = () =>
  requestFromLokiStore('readonly', (store) =>
    store.index(LOKI_FILE_KEY_INDEX).getKey(LOKI_FILE_KEY),
  );

export async function rxDb13LokiFile(): Promise<string | undefined> {
  const row = await requestFromLokiStore<{ val: string } | undefined>(
    'readonly',
    (store) => store.index(LOKI_FILE_KEY_INDEX).get(LOKI_FILE_KEY),
  );
  return row?.val;
}

export const rxDb13LokiFileExists = async () =>
  (await rxDb13LokiKey()) !== undefined;

/**
 * Fingerprints an encrypted Loki file by its length and prefix, which starts
 * with a fresh salt and IV on every save.
 */
export async function rxDb13LokiSignature(): Promise<string | undefined> {
  const file = await rxDb13LokiFile();
  if (!file) {
    return undefined;
  }
  // Joining the characters into a new string keeps the browser from holding the
  // whole file in memory.
  const start = Array.from(file.slice(0, LOKI_SIGNATURE_LENGTH)).join('');
  return `${file.length}:${start}`;
}

async function deleteRxDb13LokiFile(): Promise<void> {
  const key = await rxDb13LokiKey();
  if (key !== undefined) {
    await requestFromLokiStore('readwrite', (store) => store.delete(key));
  }
}

export async function rxDb13PlainDatabases(): Promise<string[]> {
  const candidates: string[] = [];
  for (const collection of RXDB13_COLLECTIONS) {
    for (let version = 0; version <= MAX_RXDB13_VERSION; version++) {
      candidates.push(rxDb13DexieIdb(collection, version));
    }
  }
  candidates.push(RXDB13_DEXIE_INTERNAL_IDB);
  const idbNames = await listIdbNames();
  if (idbNames) {
    return candidates.filter((name) => idbNames.includes(name));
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

async function deleteRxDb13Plain(): Promise<void> {
  for (const name of await rxDb13PlainDatabases()) {
    await deleteIdb(name);
  }
}

/**
 * Permanently deletes the RxDB 13 database for `mode` without checking for
 * open old tabs or uncopied changes; any database in the other mode is kept.
 */
export async function deleteRxDb13Database(
  mode: EncryptionMode,
): Promise<void> {
  if (mode === 'plain') {
    await deleteRxDb13Plain();
  } else {
    await deleteRxDb13LokiFile();
  }
}
