/* eslint-disable @typescript-eslint/no-explicit-any */
// Opens, closes, and deletes a single Mere database. This module isolates
// which RxDB storage each mode uses (Dexie without a password, encrypted rows
// with one), while openDatabase.ts decides which database is in use.

import {
  addRxPlugin,
  createRxDatabase,
  type RxDatabase,
  type RxStorage,
} from 'rxdb';
import { RxDBDevModePlugin } from 'rxdb/plugins/dev-mode';
import { RxDBJsonDumpPlugin } from 'rxdb/plugins/json-dump';
import { RxDBMigrationSchemaPlugin } from 'rxdb/plugins/migration-schema';
import { RxDBQueryBuilderPlugin } from 'rxdb/plugins/query-builder';
import { getRxStorageDexie } from 'rxdb/plugins/storage-dexie';
import { getRxStorageMemory } from 'rxdb/plugins/storage-memory';
import { RxDBUpdatePlugin } from 'rxdb/plugins/update';
import { DatabaseCollections } from '../app/providers/DatabaseCollections';
import { RxDBRerunFailedQueryPlugin } from '../app/providers/RxDBRerunFailedQueryPlugin';
import { databaseCollections } from './collections';
import {
  getRxStorageEncryptedRows,
  type EncryptedRowsStorage,
} from './encryptedRowsStorage';
import { committed, deleteIdb, idbExists, openExisting } from './idb';
import { deleteRowStore, RowStore, rowStoreIdbName } from './rowStore';
import type {
  DatabaseCredentials,
  DatabaseId,
  EncryptionMode,
  Slot,
} from './storageState';

if (process.env.NODE_ENV === 'development') {
  addRxPlugin(RxDBDevModePlugin);
}
addRxPlugin(RxDBUpdatePlugin);
addRxPlugin(RxDBMigrationSchemaPlugin);
addRxPlugin(RxDBJsonDumpPlugin);
addRxPlugin(RxDBQueryBuilderPlugin);
addRxPlugin(RxDBRerunFailedQueryPlugin);

/**
 * Names the database Mere uses without a password. Never open the old
 * `mere_db` with this version: Dexie 4 rewrites its RxDB 13 stores in place,
 * so a rollback could no longer read them.
 */
export const DATABASE_NAME = 'mere_db_v2';
export const ENCRYPTED_DATABASE_NAME = 'mere_db_v2_encrypted';

const SECOND_SLOT_SUFFIX = '_b';

export type AppDatabase = RxDatabase<DatabaseCollections>;

export const ALL_DATABASE_IDS: DatabaseId[] = [
  { mode: 'plain', slot: 0 },
  { mode: 'plain', slot: 1 },
  { mode: 'encrypted', slot: 0 },
  { mode: 'encrypted', slot: 1 },
];
export const sameDatabase = (left: DatabaseId, right: DatabaseId) =>
  left.mode === right.mode && left.slot === right.slot;
export const nameOf = (id: DatabaseId) =>
  (id.mode === 'plain' ? DATABASE_NAME : ENCRYPTED_DATABASE_NAME) +
  (id.slot === 1 ? SECOND_SLOT_SUFFIX : '');
export const databaseIdOf = (name: string) =>
  ALL_DATABASE_IDS.find((id) => nameOf(id) === name);
export const isEncrypted = (db: AppDatabase) =>
  databaseIdOf(db.name)?.mode === 'encrypted';
export const isInMemory = (db: AppDatabase) =>
  db.storage.name.endsWith('memory');
const plainIdbPrefix = (name: string) => `rxdb-dexie-${name}--`;
const plainInternalIdb = (name: string) =>
  `${plainIdbPrefix(name)}0--_rxdb_internal`;
const DEXIE_ATTACHMENTS_STORE = 'attachments';
const FLUSH_MARKER_ID = '__mere_flush';

const rowStores = new Map<
  string,
  { store: RowStore; storage: EncryptedRowsStorage }
>();

async function devValidated<A, B>(
  storage: RxStorage<A, B>,
): Promise<RxStorage<A, B>> {
  // RxDB's dev-mode refuses a storage without a schema validator.
  if (process.env.NODE_ENV !== 'development') return storage;
  const { wrappedValidateAjvStorage } = await import(
    'rxdb/plugins/validate-ajv'
  );
  return wrappedValidateAjvStorage({ storage }) as RxStorage<A, B>;
}

async function create(
  name: string,
  storage: RxStorage<any, any>,
  multiInstance: boolean,
) {
  const db = await createRxDatabase<DatabaseCollections>({
    name,
    storage: await devValidated(storage),
    multiInstance,
  });
  try {
    await db.addCollections<DatabaseCollections>(databaseCollections as any);
  } catch (e) {
    await db.close().catch(() => undefined);
    throw e;
  }
  return db;
}

export const openDemoDatabase = () =>
  create(DATABASE_NAME, getRxStorageMemory(), false);

async function overRowStore(store: RowStore) {
  const storage = getRxStorageEncryptedRows(store);
  try {
    // multiInstance is false: encrypted tabs sync through RowStore, not RxDB.
    const db = await create(store.name, storage, false);
    rowStores.set(store.name, { store, storage });
    return db;
  } catch (e) {
    storage.stop();
    store.close();
    throw e;
  }
}

export async function openDatabase(
  slot: Slot,
  credentials: DatabaseCredentials,
  createNew: boolean,
): Promise<AppDatabase | undefined> {
  const name = nameOf({ mode: credentials.mode, slot });
  if (credentials.mode === 'plain')
    return create(name, getRxStorageDexie(), true);
  const store = await RowStore.open(name, credentials.password, {
    create: createNew,
  });
  return store && overRowStore(store);
}

export async function openOrCreateDatabase(
  slot: Slot,
  credentials: DatabaseCredentials,
) {
  const db = await openDatabase(slot, credentials, true);
  if (!db) throw new Error(`could not create the ${credentials.mode} database`);
  return db;
}

export const damagedRecordCount = (db: AppDatabase) =>
  rowStores.get(db.name)?.store.stats.damagedRecordCount ?? 0;

export async function flushDatabase(db: AppDatabase) {
  const rows = rowStores.get(db.name);
  if (rows) return rows.store.flush();
  // Mere leaves RxDB's Dexie storage at default (possibly relaxed) durability.
  // A strict no-op commit in each DB's unused attachments store flushes prior writes.
  const prefix = plainIdbPrefix(db.name);
  const names = [
    plainInternalIdb(db.name),
    ...Object.values(db.collections).map(
      (collection: any) =>
        `${prefix}${collection.schema.version}--${collection.name}`,
    ),
  ];
  for (const name of names) {
    if (!(await idbExists(name))) continue;
    const idb = await openExisting(name);
    try {
      if (!idb.objectStoreNames.contains(DEXIE_ATTACHMENTS_STORE)) continue;
      const tx = idb.transaction(DEXIE_ATTACHMENTS_STORE, 'readwrite', {
        durability: 'strict',
      });
      tx.objectStore(DEXIE_ATTACHMENTS_STORE).put({ id: FLUSH_MARKER_ID });
      tx.objectStore(DEXIE_ATTACHMENTS_STORE).delete(FLUSH_MARKER_ID);
      await committed(tx);
    } finally {
      idb.close();
    }
  }
}

export async function destroyDatabase(db: AppDatabase) {
  const rows = rowStores.get(db.name);
  await db.remove();
  if (rows) {
    rows.storage.stop();
    await rows.store.destroy();
    rowStores.delete(db.name);
  }
}

export async function closeDatabase(db: AppDatabase) {
  await db.close().catch(() => undefined);
  const rows = rowStores.get(db.name);
  if (rows) {
    rows.storage.stop();
    rows.store.close();
    rowStores.delete(db.name);
  }
}

export async function deleteDatabase(id: DatabaseId) {
  const name = nameOf(id);
  if (id.mode === 'encrypted') return deleteRowStore(name);
  const listed = await indexedDB.databases?.().catch(() => undefined);
  if (listed) {
    const internal = plainInternalIdb(name);
    for (const { name: idb } of listed) {
      if (idb?.startsWith(plainIdbPrefix(name)) && idb !== internal)
        await deleteIdb(idb);
    }
    await deleteIdb(internal);
    return;
  }
  const db = await create(name, getRxStorageDexie(), true);
  await db.remove();
}

export async function deleteDatabasesOf(mode: EncryptionMode) {
  for (const id of ALL_DATABASE_IDS)
    if (id.mode === mode) await deleteDatabase(id);
}

export const databaseExists = (id: DatabaseId) =>
  idbExists(
    id.mode === 'plain'
      ? plainInternalIdb(nameOf(id))
      : rowStoreIdbName(nameOf(id)),
  );

export async function createEncryptedLike(
  current: AppDatabase,
  id: DatabaseId,
) {
  const rows = rowStores.get(current.name);
  if (!rows) throw new Error(`${current.name} is not open`);
  return overRowStore(await RowStore.createLike(rows.store, nameOf(id)));
}

export async function syncDatabase(db: AppDatabase) {
  // Plain Dexie reads directly from IndexedDB; only encrypted rowStores can lag.
  await rowStores.get(db.name)?.storage.sync();
}
