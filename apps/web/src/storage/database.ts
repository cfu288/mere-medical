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
import { awaitTransaction, deleteIdb, idbExists, openExistingIdb } from './idb';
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
export const PLAIN_DATABASE_NAME = 'mere_db_v2';
export const ENCRYPTED_DATABASE_NAME = 'mere_db_v2_encrypted';

const SECOND_SLOT_SUFFIX = '_b';

export type AppDatabase = RxDatabase<DatabaseCollections>;

export const ALL_DATABASE_IDS: DatabaseId[] = [
  { mode: 'plain', slot: 0 },
  { mode: 'plain', slot: 1 },
  { mode: 'encrypted', slot: 0 },
  { mode: 'encrypted', slot: 1 },
];
export const sameDatabase = (a: DatabaseId, b: DatabaseId) =>
  a.mode === b.mode && a.slot === b.slot;
export const databaseNameOf = (id: DatabaseId) =>
  (id.mode === 'plain' ? PLAIN_DATABASE_NAME : ENCRYPTED_DATABASE_NAME) +
  (id.slot === 1 ? SECOND_SLOT_SUFFIX : '');
export const databaseIdOf = (name: string) =>
  ALL_DATABASE_IDS.find((id) => databaseNameOf(id) === name);
export const isEncrypted = (db: AppDatabase) =>
  databaseIdOf(db.name)?.mode === 'encrypted';
export const isInMemory = (db: AppDatabase) =>
  db.storage.name.endsWith('memory');
const plainIdbPrefix = (name: string) => `rxdb-dexie-${name}--`;
const plainInternalIdb = (name: string) =>
  `${plainIdbPrefix(name)}0--_rxdb_internal`;
const DEXIE_ATTACHMENTS_STORE = 'attachments';
const FLUSH_MARKER_ID = '__mere_flush';

const openEncryptedDatabases = new Map<
  string,
  { store: RowStore; storage: EncryptedRowsStorage }
>();

async function withDevValidation<A, B>(
  storage: RxStorage<A, B>,
): Promise<RxStorage<A, B>> {
  // RxDB's dev-mode refuses a storage without a schema validator.
  if (process.env.NODE_ENV !== 'development') return storage;
  const { wrappedValidateAjvStorage } = await import(
    'rxdb/plugins/validate-ajv'
  );
  return wrappedValidateAjvStorage({ storage }) as RxStorage<A, B>;
}

async function openRxDatabase(
  name: string,
  storage: RxStorage<any, any>,
  multiInstance: boolean,
) {
  const db = await createRxDatabase<DatabaseCollections>({
    name,
    storage: await withDevValidation(storage),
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
  openRxDatabase(PLAIN_DATABASE_NAME, getRxStorageMemory(), false);

async function openEncryptedDatabase(store: RowStore) {
  const storage = getRxStorageEncryptedRows(store);
  try {
    // multiInstance is false: encrypted tabs sync through RowStore, not RxDB.
    const db = await openRxDatabase(store.name, storage, false);
    openEncryptedDatabases.set(store.name, { store, storage });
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
  const name = databaseNameOf({ mode: credentials.mode, slot });
  if (credentials.mode === 'plain')
    return openRxDatabase(name, getRxStorageDexie(), true);
  const store = await RowStore.open(name, credentials.password, {
    create: createNew,
  });
  return store && openEncryptedDatabase(store);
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
  openEncryptedDatabases.get(db.name)?.store.stats.damagedRecordCount ?? 0;

export async function flushDatabase(db: AppDatabase) {
  const encryptedDatabase = openEncryptedDatabases.get(db.name);
  if (encryptedDatabase) return encryptedDatabase.store.flush();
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
    const idb = await openExistingIdb(name);
    try {
      if (!idb.objectStoreNames.contains(DEXIE_ATTACHMENTS_STORE)) continue;
      const tx = idb.transaction(DEXIE_ATTACHMENTS_STORE, 'readwrite', {
        durability: 'strict',
      });
      tx.objectStore(DEXIE_ATTACHMENTS_STORE).put({ id: FLUSH_MARKER_ID });
      tx.objectStore(DEXIE_ATTACHMENTS_STORE).delete(FLUSH_MARKER_ID);
      await awaitTransaction(tx);
    } finally {
      idb.close();
    }
  }
}

export async function deleteOpenDatabase(db: AppDatabase) {
  const encryptedDatabase = openEncryptedDatabases.get(db.name);
  await db.remove();
  if (encryptedDatabase) {
    encryptedDatabase.storage.stop();
    await encryptedDatabase.store.destroy();
    openEncryptedDatabases.delete(db.name);
  }
}

export async function closeDatabase(db: AppDatabase) {
  await db.close().catch(() => undefined);
  const encryptedDatabase = openEncryptedDatabases.get(db.name);
  if (encryptedDatabase) {
    encryptedDatabase.storage.stop();
    encryptedDatabase.store.close();
    openEncryptedDatabases.delete(db.name);
  }
}

export async function deleteDatabase(id: DatabaseId) {
  const name = databaseNameOf(id);
  if (id.mode === 'encrypted') return deleteRowStore(name);
  const listed = await indexedDB.databases?.().catch(() => undefined);
  if (listed) {
    const internalIdbName = plainInternalIdb(name);
    for (const { name: idbName } of listed) {
      if (
        idbName?.startsWith(plainIdbPrefix(name)) &&
        idbName !== internalIdbName
      )
        await deleteIdb(idbName);
    }
    await deleteIdb(internalIdbName);
    return;
  }
  const db = await openRxDatabase(name, getRxStorageDexie(), true);
  await db.remove();
}

export async function deleteDatabasesOf(mode: EncryptionMode) {
  for (const id of ALL_DATABASE_IDS)
    if (id.mode === mode) await deleteDatabase(id);
}

export const databaseExists = (id: DatabaseId) =>
  idbExists(
    id.mode === 'plain'
      ? plainInternalIdb(databaseNameOf(id))
      : rowStoreIdbName(databaseNameOf(id)),
  );

export async function createEncryptedWithSameKey(
  current: AppDatabase,
  id: DatabaseId,
) {
  const encryptedDatabase = openEncryptedDatabases.get(current.name);
  if (!encryptedDatabase) throw new Error(`${current.name} is not open`);
  return openEncryptedDatabase(
    await RowStore.createWithSameKey(
      encryptedDatabase.store,
      databaseNameOf(id),
    ),
  );
}

export async function syncDatabase(db: AppDatabase) {
  // Plain Dexie reads directly from IndexedDB; only encrypted databases can lag.
  await openEncryptedDatabases.get(db.name)?.storage.sync();
}
