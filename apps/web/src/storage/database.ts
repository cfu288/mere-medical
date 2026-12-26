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
import { committed, deleteIdb, idbExists, openExisting } from './idb';
import { deleteRowStore, RowStore, rowStoreIdbName } from './rowStore';
import type { Access, Copy, Mode, Slot } from './storageState';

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

export type AppDatabase = RxDatabase<DatabaseCollections>;

export const ALL_COPIES: Copy[] = [
  { mode: 'plain', slot: 0 },
  { mode: 'plain', slot: 1 },
  { mode: 'encrypted', slot: 0 },
  { mode: 'encrypted', slot: 1 },
];
export const sameCopy = (a: Copy, b: Copy) =>
  a.mode === b.mode && a.slot === b.slot;
export const nameOf = (copy: Copy) =>
  (copy.mode === 'plain' ? DATABASE_NAME : ENCRYPTED_DATABASE_NAME) +
  (copy.slot ? '_b' : '');
export const copyNamed = (name: string) =>
  ALL_COPIES.find((copy) => nameOf(copy) === name);
const plainIdbPrefix = (name: string) => `rxdb-dexie-${name}--`;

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

export async function openCopy(
  slot: Slot,
  access: Access,
  createNew: boolean,
): Promise<AppDatabase | undefined> {
  const name = nameOf({ mode: access.mode, slot });
  if (access.mode === 'plain') return create(name, getRxStorageDexie(), true);
  const store = await RowStore.open(name, access.password, {
    create: createNew,
  });
  return store && overRowStore(store);
}

export async function openOrCreateCopy(slot: Slot, access: Access) {
  const db = await openCopy(slot, access, true);
  if (!db) throw new Error(`could not create the ${access.mode} database`);
  return db;
}

export const damagedRecords = (db: AppDatabase) =>
  rowStores.get(db.name)?.store.stats.damagedRecords ?? 0;

export async function flushDatabase(db: AppDatabase) {
  const rows = rowStores.get(db.name);
  if (rows) return rows.store.flush();
  // Mere leaves RxDB's Dexie storage at default (possibly relaxed) durability.
  // A strict no-op commit in each DB's unused attachments store flushes prior writes.
  const prefix = plainIdbPrefix(db.name);
  const names = [
    `${prefix}0--_rxdb_internal`,
    ...Object.values(db.collections).map(
      (c: any) => `${prefix}${c.schema.version}--${c.name}`,
    ),
  ];
  for (const name of names) {
    if (!(await idbExists(name))) continue;
    const idb = await openExisting(name);
    try {
      if (!idb.objectStoreNames.contains('attachments')) continue;
      const tx = idb.transaction('attachments', 'readwrite', {
        durability: 'strict',
      });
      tx.objectStore('attachments').put({ id: '__mere_flush' });
      tx.objectStore('attachments').delete('__mere_flush');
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

export async function deleteCopy(copy: Copy) {
  const name = nameOf(copy);
  if (copy.mode === 'encrypted') return deleteRowStore(name);
  const listed = await indexedDB.databases?.().catch(() => undefined);
  if (listed) {
    const internal = `${plainIdbPrefix(name)}0--_rxdb_internal`;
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

export async function deleteCopiesOf(mode: Mode) {
  for (const copy of ALL_COPIES) if (copy.mode === mode) await deleteCopy(copy);
}

export const copyExists = (copy: Copy) =>
  idbExists(
    copy.mode === 'plain'
      ? `${plainIdbPrefix(nameOf(copy))}0--_rxdb_internal`
      : rowStoreIdbName(nameOf(copy)),
  );

export async function createEncryptedLike(current: AppDatabase, copy: Copy) {
  const rows = rowStores.get(current.name);
  if (!rows) throw new Error(`${current.name} is not open`);
  return overRowStore(await RowStore.createLike(rows.store, nameOf(copy)));
}

export async function syncDatabase(db: AppDatabase) {
  // Plain Dexie reads directly from IndexedDB; only encrypted rowStores can lag.
  await rowStores.get(db.name)?.storage.sync();
}
