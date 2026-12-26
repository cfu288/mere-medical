// Locates and deletes legacy IndexedDB data left by the previous Mere release (RxDB 13):
// one Dexie database per collection and schema version (unencrypted), or one encrypted
// LokiJS file in IDBCatalog. reader.ts reads and migrates the documents.

import { deleteIdb, idbExists, openExisting, request } from '../idb';

export const LEGACY_DATABASE_NAME = 'mere_db';
export const legacyDexieIdb = (collection: string, version: number) =>
  `rxdb-dexie-${LEGACY_DATABASE_NAME}--${version}--${collection}`;
export const LEGACY_DEXIE_INTERNAL_IDB = legacyDexieIdb('_rxdb_internal', 0);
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

export async function legacyLokiFile(): Promise<string | undefined> {
  return (await lokiRow<{ val: string }>((i) => i.get(LOKI_APPKEY)))?.val;
}

export async function legacyLokiFileExists(): Promise<boolean> {
  return (await lokiRow((i) => i.getKey(LOKI_APPKEY))) !== undefined;
}

/**
 * Identifies one saved version of the old encrypted file by its length and
 * random, per-save first characters. Copies them one by one so a plain slice
 * does not keep the whole file in memory (V8 sliced strings).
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
  const candidates: string[] = [];
  for (const collection of LEGACY_COLLECTIONS) {
    for (let v = 0; v <= MAX_LEGACY_VERSION; v++)
      candidates.push(legacyDexieIdb(collection, v));
  }
  candidates.push(LEGACY_DEXIE_INTERNAL_IDB);
  const listed = await indexedDB.databases?.().catch(() => undefined);
  if (listed) {
    const names = new Set(listed.map((d) => d.name));
    return candidates.filter((n) => names.has(n));
  }
  const exists = await Promise.all(candidates.map(idbExists));
  return candidates.filter((_, i) => exists[i]);
}

export async function legacyPlainHoldsRecords(): Promise<boolean> {
  for (const name of await legacyPlainDatabases()) {
    if (name === LEGACY_DEXIE_INTERNAL_IDB) continue;
    const db = await openExisting(name);
    try {
      for (const store of ['docs', 'deleted-docs']) {
        if (!db.objectStoreNames.contains(store)) continue;
        const count = await request(
          db.transaction(store).objectStore(store).count(),
        );
        if (count > 0) return true;
      }
    } finally {
      db.close();
    }
  }
  return false;
}

export async function deleteLegacyPlain(): Promise<void> {
  for (const name of await legacyPlainDatabases()) await deleteIdb(name);
}
