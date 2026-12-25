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
import { DatabaseCollections } from '../DatabaseCollections';
import { RxDBRerunFailedQueryPlugin } from '../RxDBRerunFailedQueryPlugin';
import { databaseCollections } from './collections';
import { copyInto } from './copyInto';
import {
  getRxStorageEncryptedRows,
  type EncryptedRowsStorage,
} from './encryptedRowsStorage';
import { committed, deleteIdb, idbExists, openExisting } from './idb';
import {
  deleteLegacyLokiFile,
  deleteLegacyPlain,
  legacyLokiFileExists,
  legacyLokiSignature,
  legacyPlainDatabases,
  legacyPlainHoldsRecords,
} from './legacy/names';
import { streamLegacy } from './legacy/reader';
import {
  OldTabsOpenError,
  oldTabsMayBeOpen,
  waitForNoOldTabs,
} from './oldTabs';
import {
  deleteRowStore,
  RowStore,
  rowStoreIdbName,
  WrongPasswordError,
} from './rowStore';
import {
  readStorageState,
  updateStorageState,
  type Access,
  type Copy,
  type Mode,
  type Slot,
  type StorageState,
} from './storageState';

if (process.env.NODE_ENV === 'development') {
  addRxPlugin(RxDBDevModePlugin);
}
addRxPlugin(RxDBUpdatePlugin);
addRxPlugin(RxDBMigrationSchemaPlugin);
addRxPlugin(RxDBJsonDumpPlugin);
addRxPlugin(RxDBQueryBuilderPlugin);
addRxPlugin(RxDBRerunFailedQueryPlugin);

// Never open legacy 'mere_db' with Dexie 4; it rewrites RxDB 13 stores in place, breaking rollback.
export const DATABASE_NAME = 'mere_db_v2';
export const ENCRYPTED_DATABASE_NAME = 'mere_db_v2_encrypted';
const MAX_ATTEMPTS = 2;
export const START_LOCK = 'mere-start';

export type AppDatabase = RxDatabase<DatabaseCollections>;

const ALL_COPIES: Copy[] = [
  { mode: 'plain', slot: 0 },
  { mode: 'plain', slot: 1 },
  { mode: 'encrypted', slot: 0 },
  { mode: 'encrypted', slot: 1 },
];
const sameCopy = (a: Copy, b: Copy) => a.mode === b.mode && a.slot === b.slot;
const nameOf = (copy: Copy) =>
  (copy.mode === 'plain' ? DATABASE_NAME : ENCRYPTED_DATABASE_NAME) +
  (copy.slot ? '_b' : '');
const copyNamed = (name: string) =>
  ALL_COPIES.find((copy) => nameOf(copy) === name);
const plainIdbPrefix = (name: string) => `rxdb-dexie-${name}--`;

export class UpdateFailedError extends Error {
  constructor(public readonly reason?: unknown) {
    super(
      'the records from before the update could not be moved on this device',
    );
    this.name = 'UpdateFailedError';
  }
}

export class ModeChangedError extends Error {
  constructor() {
    super('the encryption setting changed in another tab');
    this.name = 'ModeChangedError';
  }
}

export class ModeChangeLostError extends Error {
  constructor() {
    super('the last change did not survive a crash; it was undone');
    this.name = 'ModeChangeLostError';
  }
}

export type OpeningStep =
  | { name: 'starting' }
  | { name: 'waiting-for-tabs'; tabs: number }
  | { name: 'copying'; copied: number };

type OnProgress = (step: OpeningStep) => void;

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

async function openCopy(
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

async function openOrCreateCopy(slot: Slot, access: Access) {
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

async function deleteCopy(copy: Copy) {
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

const copyExists = (copy: Copy) =>
  idbExists(
    copy.mode === 'plain'
      ? `${plainIdbPrefix(nameOf(copy))}0--_rxdb_internal`
      : rowStoreIdbName(nameOf(copy)),
  );

async function hasDocuments(db: AppDatabase) {
  const counts = await Promise.all(
    Object.values(db.collections).map(
      (c: any) => c.count().exec() as Promise<number>,
    ),
  );
  return counts.some((n) => n > 0);
}

async function collectionCounts(
  db: AppDatabase,
): Promise<Record<string, number>> {
  const counts: Record<string, number> = {};
  for (const [name, collection] of Object.entries(db.collections)) {
    counts[name] = await (collection as any).count().exec();
  }
  return counts;
}

async function holdsCounts(db: AppDatabase, expected: Record<string, number>) {
  const actual = await collectionCounts(db);
  return Object.entries(expected).every(
    ([name, count]) => actual[name] === count,
  );
}

export const legacyHolds = (mode: Mode) =>
  mode === 'plain' ? legacyPlainHoldsRecords() : legacyLokiFileExists();

const LAST_WRITE_INDEX = '[_meta.lwt+id]';

export async function legacyFingerprint(mode: Mode): Promise<string> {
  if (mode === 'encrypted') return (await legacyLokiSignature()) ?? 'none';
  const parts: string[] = [];
  for (const name of await legacyPlainDatabases()) {
    const summary = await new Promise<string>((resolve) => {
      const req = indexedDB.open(name);
      req.onerror = () => resolve('unreadable');
      req.onsuccess = () => {
        const idb = req.result;
        const stores = ['docs', 'deleted-docs'].filter((store) =>
          idb.objectStoreNames.contains(store),
        );
        if (!stores.length) {
          idb.close();
          return resolve('empty');
        }
        const tx = idb.transaction(stores);
        const counts = stores.map((store) => tx.objectStore(store).count());
        // Counts miss in-place edits; RxDB 13's [_meta.lwt+id] index advances on every write.
        const newest = stores.map((store) => {
          const os = tx.objectStore(store);
          return os.indexNames.contains(LAST_WRITE_INDEX)
            ? os.index(LAST_WRITE_INDEX).openKeyCursor(null, 'prev')
            : undefined;
        });
        tx.oncomplete = () => {
          idb.close();
          resolve(
            stores
              .map(
                (_, i) =>
                  `${counts[i].result}@${(newest[i]?.result?.key as unknown[] | undefined)?.[0] ?? null}`,
              )
              .join(','),
          );
        };
        tx.onabort = () => {
          idb.close();
          resolve('unreadable');
        };
      };
    });
    parts.push(`${name}:${summary}`);
  }
  return parts.join('|') || 'none';
}

export async function legacyIntact(legacy: {
  mode: Mode;
  fingerprint: string;
}): Promise<boolean> {
  const current = await legacyFingerprint(legacy.mode);
  if (current === legacy.fingerprint) return true;
  if (legacy.mode !== 'plain' || current === 'none') return false;
  const databases = (fingerprint: string) =>
    fingerprint.split(/\|(?=rxdb-dexie-)/);
  const copied = new Set(databases(legacy.fingerprint));
  return databases(current).every((part) => copied.has(part));
}

export async function selectedMode(previousSetting: boolean): Promise<Mode> {
  return (
    (await readStorageState())?.mode ??
    (previousSetting ? 'encrypted' : 'plain')
  );
}

// Opens the user's database at startup, one tab at a time.
// Finishes or undoes any interrupted change before opening, and copies
// RxDB 13 records on the first start after an update.
export function openAppDatabase(
  access: Access,
  onProgress: OnProgress = () => undefined,
): Promise<AppDatabase> {
  return navigator.locks.request(START_LOCK, () =>
    start(access, onProgress),
  ) as unknown as Promise<AppDatabase>;
}

// Deletes the RxDB 13 copy on the first start after the copy, once the new
// database opens with records.
// Keeps it, with no time limit, whenever it might hold records the new database
// lacks.
async function retireLegacy(db: AppDatabase): Promise<void> {
  const state = await readStorageState();
  if (state?.phase !== 'ready' || !state.legacy) return;
  const { legacy } = state;
  if (damagedRecords(db) > 0 || !(await hasDocuments(db))) return;

  if (await oldTabsMayBeOpen()) return;
  if (!(await legacyIntact(legacy))) return;

  if (legacy.mode === 'plain') await deleteLegacyPlain();
  else await deleteLegacyLokiFile();
  await updateStorageState({ type: 'LEGACY_DELETED' });
}

async function start(
  access: Access,
  onProgress: OnProgress,
): Promise<AppDatabase> {
  const { mode } = access;
  const state = await readStorageState();
  if (state && state.mode !== mode) throw new ModeChangedError();

  switch (state?.phase) {
    case undefined: {
      if (await legacyHolds(mode)) return copyLegacy(access, state, onProgress);
      const db = await openOrCreateCopy(0, access);
      await updateStorageState({ type: 'STARTED_EMPTY', mode });
      return db;
    }

    case 'copying':
      return copyLegacy(access, state, onProgress);

    case 'unconfirmed':
    case 'ready': {
      const verified =
        state.phase === 'unconfirmed' && (await openVerified(state, access));
      try {
        for (const copy of ALL_COPIES) {
          if (!sameCopy(copy, state) && (await copyExists(copy)))
            await deleteCopy(copy);
        }
      } catch (e) {
        if (verified) await closeDatabase(verified);
        throw e;
      }
      const db = verified || (await openOrCreateCopy(state.slot, access));
      await retireLegacy(db).catch(console.error);
      return db;
    }
  }
}

// Opens a just-changed database, checks its record counts, and goes back to the previous one if that fails.
async function openVerified(
  state: Extract<StorageState, { phase: 'unconfirmed' }>,
  access: Access,
): Promise<AppDatabase> {
  let db: AppDatabase | undefined;
  try {
    db = await openCopy(state.slot, access, false);
    if (db && (await holdsCounts(db, state.expectedCounts))) {
      // Confirm durably before deleting the old copy so a mid-delete crash cannot roll back to a half-deleted copy.
      await updateStorageState({ type: 'SWITCH_CONFIRMED' });
      return db;
    }
  } catch (e) {
    if (e instanceof WrongPasswordError) throw e;
    console.error(e);
  }
  if (db) await closeDatabase(db);
  await updateStorageState({ type: 'SWITCH_UNDONE' });
  throw new ModeChangeLostError();
}

async function copyLegacy(
  access: Access,
  state: Extract<StorageState, { phase: 'copying' }> | undefined,
  onProgress: OnProgress,
): Promise<AppDatabase> {
  const { mode } = access;
  const into: Copy = { mode, slot: state?.slot ?? 0 };
  const attempts = state?.attempts ?? 0;
  if (attempts >= MAX_ATTEMPTS) throw new UpdateFailedError();
  await waitForNoOldTabs((tabs) =>
    onProgress(
      tabs > 0 ? { name: 'waiting-for-tabs', tabs } : { name: 'starting' },
    ),
  );
  onProgress({ name: 'starting' });
  const other: Mode = mode === 'plain' ? 'encrypted' : 'plain';
  if (state && !(await legacyHolds(mode)) && (await legacyHolds(other))) {
    await deleteCopy(into);
    await updateStorageState({ type: 'COPY_SOURCE_CHANGED', mode: other });
    throw new ModeChangedError();
  }
  // Decrypt before mutating state or deleting into, so a wrong password changes nothing.
  const legacy = await streamLegacy(access, databaseCollections as any);
  console.debug('storage: copying the records from before the update');
  // Use legacy.signature from the decrypted file so a save made since then is still detected.
  const fingerprint = legacy.signature ?? (await legacyFingerprint(mode));
  await updateStorageState({ type: 'COPY_STARTED', mode });
  await deleteCopy(into);
  const db = await openOrCreateCopy(into.slot, access);
  try {
    const copied = await copyInto(db, legacy.batches, (copied) =>
      onProgress({ name: 'copying', copied }),
    );
    await flushDatabase(db);
    if ((await legacyFingerprint(mode)) !== fingerprint) {
      throw new OldTabsOpenError();
    }
    await updateStorageState({
      type: 'COPY_FINISHED',
      legacy: { mode, fingerprint },
    });
    console.debug(`storage: copied and verified ${copied} records`);
    return db;
  } catch (e) {
    await closeDatabase(db);
    if (e instanceof OldTabsOpenError) {
      // Revert attempts increment; open old tabs are not a device failure.
      await updateStorageState({ type: 'COPY_POSTPONED' });
      throw e;
    }
    if (attempts + 1 >= MAX_ATTEMPTS) throw new UpdateFailedError(e);
    throw e;
  }
}

// Builds the empty database for changing encryption;
// createReplacementDatabase does it for backups. After commitDatabase,
// finishModeChange (or next start for backups or interrupted changes)
// checks it and deletes the old one.
export async function createOtherModeDatabase(
  access: Access,
): Promise<AppDatabase> {
  await deleteCopy({ mode: access.mode, slot: 0 });
  return openOrCreateCopy(0, access);
}

export async function assertSelected(db: AppDatabase): Promise<void> {
  const state = await readStorageState();
  if (state && nameOf(state) !== db.name) {
    throw new Error('your records were just replaced, reload Mere first');
  }
}

export async function createReplacementDatabase(
  current: AppDatabase,
): Promise<AppDatabase> {
  await assertSelected(current);
  const from = copyNamed(current.name);
  if (!from) throw new Error(`${current.name} is not a stored copy`);
  const copy: Copy = { mode: from.mode, slot: from.slot === 0 ? 1 : 0 };
  await deleteCopy(copy);
  if (copy.mode === 'plain')
    return openOrCreateCopy(copy.slot, { mode: 'plain' });
  const rows = rowStores.get(current.name);
  if (!rows) throw new Error(`${current.name} is not open`);
  return overRowStore(await RowStore.createLike(rows.store, nameOf(copy)));
}

export function finishModeChange(access: Access): Promise<void> {
  return navigator.locks.request(START_LOCK, async () => {
    await closeDatabase(await start(access, () => undefined));
  }) as unknown as Promise<void>;
}

export async function syncDatabase(db: AppDatabase) {
  // Plain Dexie reads directly from IndexedDB; only encrypted rowStores can lag.
  await rowStores.get(db.name)?.storage.sync();
}

export async function commitDatabase(target: AppDatabase): Promise<void> {
  const to = copyNamed(target.name);
  if (!to) throw new Error(`${target.name} is not a stored copy`);
  await updateStorageState({
    type: 'SWITCHED',
    to,
    expectedCounts: await collectionCounts(target),
  });
}
