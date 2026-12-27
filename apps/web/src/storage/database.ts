/* eslint-disable @typescript-eslint/no-explicit-any */
// Opens, closes, and deletes unencrypted and password-protected databases.
// They are stored in different ways, so this file hides which storage each
// one uses from the rest of the app.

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
 * Base name for unencrypted app databases, distinct from `mere_db` used by
 * RxDB 13. Opening `mere_db` with this version modifies it so an RxDB 13
 * rollback can no longer read it.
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
const plainIdbPrefix = (name: string) => `rxdb-dexie-${name}--`;
const plainInternalIdb = (name: string) =>
  `${plainIdbPrefix(name)}0--_rxdb_internal`;
const DEXIE_ATTACHMENTS_STORE = 'attachments';
const FLUSH_MARKER_ID = '__mere_flush';

const openEncryptedDatabases = new Map<
  string,
  { store: RowStore; storage: EncryptedRowsStorage }
>();

// RxDB's dev-mode plugin rejects storage without a schema validator.
async function withDevValidation<A, B>(
  storage: RxStorage<A, B>,
): Promise<RxStorage<A, B>> {
  if (process.env.NODE_ENV !== 'development') {
    return storage;
  }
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
    // Encrypted tabs sync through RowStore instead of RxDB multi-instance.
    const db = await openRxDatabase(store.name, storage, false);
    openEncryptedDatabases.set(store.name, { store, storage });
    return db;
  } catch (e) {
    storage.stop();
    store.close();
    throw e;
  }
}

/**
 * Opens the database for a slot and credentials, or creates it if missing.
 * App code should call `openAppDatabase` instead, which knows which database
 * holds the user's records.
 */
export async function openDatabase(
  slot: Slot,
  credentials: DatabaseCredentials,
): Promise<AppDatabase> {
  const name = databaseNameOf({ mode: credentials.mode, slot });
  if (credentials.mode === 'plain') {
    return openRxDatabase(name, getRxStorageDexie(), true);
  }
  return openEncryptedDatabase(await RowStore.open(name, credentials.password));
}

export async function collectionCounts(
  db: AppDatabase,
): Promise<Record<string, number>> {
  const counts: Record<string, number> = {};
  for (const [name, collection] of Object.entries(db.collections)) {
    counts[name] = await (collection as any).count().exec();
  }
  return counts;
}

/**
 * Counts the records that failed to decrypt and are missing from the app, so
 * Mere can warn the user and refuse changes that would delete them for good.
 * Always 0 for databases without password protection.
 */
export const damagedRecordCount = (db: AppDatabase) =>
  openEncryptedDatabases.get(db.name)?.store.damagedRecordCount ?? 0;

/**
 * Ensures saved records are written to disk so they survive a crash. This
 * matters because Mere deletes the old copy after switching to a new one.
 */
export async function flushDatabase(db: AppDatabase) {
  // RxDB does not ask the browser to flush plain records to disk, so a crash
  // could lose them. Writing and deleting a marker in a strict transaction
  // flushes the earlier writes too. Encrypted databases already flush on
  // every save.
  if (isEncrypted(db)) {
    return;
  }
  const prefix = plainIdbPrefix(db.name);
  const names = [
    plainInternalIdb(db.name),
    ...Object.values(db.collections).map(
      (collection: any) =>
        `${prefix}${collection.schema.version}--${collection.name}`,
    ),
  ];
  for (const name of names) {
    const idb = await openExistingIdb(name);
    if (!idb) {
      continue;
    }
    try {
      if (!idb.objectStoreNames.contains(DEXIE_ATTACHMENTS_STORE)) {
        continue;
      }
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

export async function closeDatabase(db: AppDatabase) {
  await db.close().catch(() => undefined);
  const encryptedDatabase = openEncryptedDatabases.get(db.name);
  if (encryptedDatabase) {
    encryptedDatabase.storage.stop();
    encryptedDatabase.store.close();
    openEncryptedDatabases.delete(db.name);
  }
}

/**
 * Permanently deletes a database from browser storage. Close it in every tab
 * first, because an open tab loses its connection.
 */
export async function deleteDatabase(id: DatabaseId) {
  const name = databaseNameOf(id);
  if (id.mode === 'encrypted') {
    return deleteRowStore(name);
  }
  const listed = await indexedDB.databases?.().catch(() => undefined);
  if (listed) {
    const internalIdbName = plainInternalIdb(name);
    for (const { name: idbName } of listed) {
      if (
        idbName?.startsWith(plainIdbPrefix(name)) &&
        idbName !== internalIdbName
      ) {
        await deleteIdb(idbName);
      }
    }
    await deleteIdb(internalIdbName);
    return;
  }
  const db = await openRxDatabase(name, getRxStorageDexie(), true);
  await db.remove();
}

export async function deleteOpenDatabase(db: AppDatabase) {
  const id = databaseIdOf(db.name);
  await closeDatabase(db);
  if (id) {
    await deleteDatabase(id);
  }
}

export const databaseExists = (id: DatabaseId) =>
  idbExists(
    id.mode === 'plain'
      ? plainInternalIdb(databaseNameOf(id))
      : rowStoreIdbName(databaseNameOf(id)),
  );

/**
 * Creates an empty encrypted database at `id` with the same password as
 * `current`, so an import does not ask for it again. Throws if a database
 * exists at `id`, or if `current` is not open and encrypted.
 */
export async function createEncryptedWithSameKey(
  current: AppDatabase,
  id: DatabaseId,
) {
  const encryptedDatabase = openEncryptedDatabases.get(current.name);
  if (!encryptedDatabase) {
    throw new Error(`${current.name} is not open`);
  }
  return openEncryptedDatabase(
    await RowStore.createWithSameKey(
      encryptedDatabase.store,
      databaseNameOf(id),
    ),
  );
}

/**
 * Loads records that other tabs saved to an encrypted database. Call this
 * before copying the database, or the copy can miss those records.
 */
export async function syncDatabase(db: AppDatabase) {
  // Plain Dexie reads from IndexedDB. Only encrypted databases can lag.
  await openEncryptedDatabases.get(db.name)?.storage.sync();
}
