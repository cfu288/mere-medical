import { deleteIdb, idbExists, openExisting, request } from '../idb';

/** Where the previous storage format (RxDB 13) kept its data. Nothing here ever writes to it, except the deletes. */
export const LEGACY_DATABASE_NAME = 'mere_db';
/** RxDB 13 Dexie kept one IndexedDB database per collection and schema version. */
export const legacyDexieIdb = (collection: string, version: number) =>
  `rxdb-dexie-${LEGACY_DATABASE_NAME}--${version}--${collection}`;
export const LEGACY_DEXIE_INTERNAL_IDB = legacyDexieIdb('_rxdb_internal', 0);
/** sylviejs kept the encrypted LokiJS file as one row of this database. */
const LOKI_CATALOG_IDB = 'IDBCatalog';
const LOKI_STORE = 'IDBAKV';
const LOKI_APPKEY = `sylvie,${LEGACY_DATABASE_NAME}.db`;

const LEGACY_COLLECTIONS = [
  'clinical_documents',
  'connection_documents',
  'user_documents',
  'user_preferences',
  'summary_page_preferences',
  'instance_config',
  'vector_storage',
  'uspstf_recommendation_documents',
];
const MAX_LEGACY_VERSION = 12;

async function lokiRow<T>(
  read: (index: IDBIndex) => IDBRequest<T>,
): Promise<T | undefined> {
  if (!(await idbExists(LOKI_CATALOG_IDB))) return undefined;
  const db = await openExisting(LOKI_CATALOG_IDB);
  try {
    if (!db.objectStoreNames.contains(LOKI_STORE)) return undefined;
    return await request(
      read(db.transaction(LOKI_STORE).objectStore(LOKI_STORE).index('appkey')),
    );
  } finally {
    db.close();
  }
}

/** The encrypted LokiJS file as stored: base64 with sylviejs's alphabet. */
export async function legacyLokiFile(): Promise<string | undefined> {
  return (await lokiRow<{ val: string }>((i) => i.get(LOKI_APPKEY)))?.val;
}

export async function legacyLokiFileExists(): Promise<boolean> {
  return (await lokiRow((i) => i.getKey(LOKI_APPKEY))) !== undefined;
}

/**
 * Changes whenever RxDB 13 saves the file: every save draws a new salt and IV.
 * The characters are copied out, because a slice would keep the whole file string alive.
 */
export const lokiSignatureOf = (file: string) =>
  `${file.length}:${Array.from(file.slice(0, 64)).join('')}`;

export async function legacyLokiSignature(): Promise<string | undefined> {
  const file = await legacyLokiFile();
  return file && lokiSignatureOf(file);
}

export async function deleteLegacyLokiFile(): Promise<void> {
  if (!(await legacyLokiFileExists())) return;
  const db = await openExisting(LOKI_CATALOG_IDB);
  try {
    const store = db
      .transaction(LOKI_STORE, 'readwrite')
      .objectStore(LOKI_STORE);
    const key = await request(store.index('appkey').getKey(LOKI_APPKEY));
    if (key !== undefined) await request(store.delete(key));
  } finally {
    db.close();
  }
}

export async function legacyPlainDatabases(): Promise<string[]> {
  const candidates = [LEGACY_DEXIE_INTERNAL_IDB];
  for (const collection of LEGACY_COLLECTIONS) {
    for (let v = 0; v <= MAX_LEGACY_VERSION; v++)
      candidates.push(legacyDexieIdb(collection, v));
  }
  // One listing where the browser has it (Firefox 126+); else probe the known names.
  const listed = await indexedDB.databases?.().catch(() => undefined);
  if (listed) {
    const names = new Set(listed.map((d) => d.name));
    return candidates.filter((n) => names.has(n));
  }
  const exists = await Promise.all(candidates.map(idbExists));
  return candidates.filter((_, i) => exists[i]);
}

export async function deleteLegacyPlain(): Promise<void> {
  for (const name of await legacyPlainDatabases()) await deleteIdb(name);
}
