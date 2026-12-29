/* eslint-disable @typescript-eslint/no-explicit-any */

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
import {
  awaitTransaction,
  deleteIdb,
  idbExists,
  openExistingIdb,
  listIdbNames,
} from './idb';
import { deleteRowStore, RowStore, rowStoreIdbName } from './rowStore';
import type { DatabaseCredentials, DatabaseId, Slot } from './storageState';

if (process.env.NODE_ENV === 'development') {
  addRxPlugin(RxDBDevModePlugin);
}
addRxPlugin(RxDBUpdatePlugin);
addRxPlugin(RxDBMigrationSchemaPlugin);
addRxPlugin(RxDBJsonDumpPlugin);
addRxPlugin(RxDBQueryBuilderPlugin);
addRxPlugin(RxDBRerunFailedQueryPlugin);

/**
 * Separate from `mere_db`; opening the RxDB 13 database here would break rollbacks.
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
const plainCollectionIdbs = (name: string) =>
  Object.entries(databaseCollections).map(
    ([collection, { schema }]) =>
      `${plainIdbPrefix(name)}${schema.version}--${collection}`,
  );
const DEXIE_ATTACHMENTS_STORE = 'attachments';
const FLUSH_MARKER_ID = '__mere_flush';

const openEncryptedDatabases = new Map<
  string,
  { store: RowStore; storage: EncryptedRowsStorage }
>();

/**
 * RxDB's dev-mode plugin rejects storage without a schema validator.
 */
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
  { multiInstance }: { multiInstance: boolean },
) {
  const db = await createRxDatabase<DatabaseCollections>({
    name,
    storage: await withDevValidation(storage),
    multiInstance,
  });
  try {
    await db.addCollections<DatabaseCollections>(databaseCollections);
  } catch (e) {
    await db.close().catch(() => undefined);
    throw e;
  }
  return db;
}

export const openDemoDatabase = () =>
  openRxDatabase(PLAIN_DATABASE_NAME, getRxStorageMemory(), {
    multiInstance: false,
  });

async function openEncryptedDatabase(store: RowStore) {
  const storage = getRxStorageEncryptedRows(store);
  try {
    // Encrypted tabs sync through RowStore instead of RxDB multi-instance.
    const db = await openRxDatabase(store.name, storage, {
      multiInstance: false,
    });
    openEncryptedDatabases.set(store.name, { store, storage });
    return db;
  } catch (e) {
    storage.stop();
    store.close();
    throw e;
  }
}

/**
 * Opens the database in `slot` for `credentials.mode`, creating it (with
 * `credentials.password` if encrypted) when missing.
 */
export async function openDatabaseInSlot(
  slot: Slot,
  credentials: DatabaseCredentials,
): Promise<AppDatabase> {
  const name = databaseNameOf({ mode: credentials.mode, slot });
  if (credentials.mode === 'plain') {
    return openRxDatabase(name, getRxStorageDexie(), { multiInstance: true });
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

export const damagedRecordCount = (db: AppDatabase) =>
  openEncryptedDatabases.get(db.name)?.store.damagedRecordCount ?? 0;

/**
 * Prompts IndexedDB to flush plain RxDB writes to disk before switching
 * databases, so the next open sees every record. Skipped when encrypted or when
 * a store is missing; browsers do not guarantee a flush.
 */
export async function flushDatabase(db: AppDatabase) {
  // RowStore already writes with strict durability.
  if (isEncrypted(db)) {
    return;
  }
  const names = [plainInternalIdb(db.name), ...plainCollectionIdbs(db.name)];
  for (const name of names) {
    const idb = await openExistingIdb(name);
    if (!idb) {
      continue;
    }
    try {
      if (!idb.objectStoreNames.contains(DEXIE_ATTACHMENTS_STORE)) {
        continue;
      }
      // Plain RxDB writes use relaxed durability; a strict no-op on
      // `attachments` prompts IndexedDB to flush the database to disk without
      // touching record stores.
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

/**
 * Closes `db`. Always use this instead of `db.close()` on encrypted databases
 * so the row store's IndexedDB connection and sync are also closed.
 */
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
 * Permanently deletes `id` without checking whether it is the active
 * database. Close other tabs first: deleting closes their connections, which
 * makes encrypted saves throw `'row store closed'` and lets Dexie reopen a
 * deleted plain database as empty.
 */
export async function deleteDatabase(id: DatabaseId) {
  const name = databaseNameOf(id);
  if (id.mode === 'encrypted') {
    return deleteRowStore(name);
  }
  const idbNames = (await listIdbNames()) ?? plainCollectionIdbs(name);
  const internalIdbName = plainInternalIdb(name);
  for (const idbName of idbNames) {
    if (
      idbName.startsWith(plainIdbPrefix(name)) &&
      idbName !== internalIdbName
    ) {
      await deleteIdb(idbName);
    }
  }
  // Delete the internal database last so `databaseExists` stays true if
  // deletion stops partway through.
  await deleteIdb(internalIdbName);
}

/**
 * Closes `db` in this tab and permanently deletes it without checking whether
 * it is the active database. Close other tabs first: deleting closes their
 * connections, which breaks encrypted saves and lets Dexie reopen a deleted
 * plain database as empty.
 */
export async function deleteOpenDatabase(db: AppDatabase) {
  const id = databaseIdOf(db.name);
  await closeDatabase(db);
  if (id) {
    await deleteDatabase(id);
  }
}

export function databaseExists(id: DatabaseId) {
  const name = databaseNameOf(id);
  const idbName =
    id.mode === 'plain' ? plainInternalIdb(name) : rowStoreIdbName(name);
  return idbExists(idbName);
}

/**
 * Creates a new encrypted database in `id` sharing `current`'s data key so
 * callers can import a backup without re-prompting for the password. `current`
 * must be an open encrypted database, and `id` must not already exist on disk.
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
 * Pulls in saves from other tabs; call before copying an encrypted database.
 */
export async function syncDatabase(db: AppDatabase) {
  await openEncryptedDatabases.get(db.name)?.storage.sync();
}
