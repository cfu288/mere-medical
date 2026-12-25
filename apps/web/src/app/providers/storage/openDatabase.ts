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
import {
  readAppState,
  writeAppState,
  type AppState,
  type Cleanup,
  type CopyId,
  type Mode,
  type Slot,
} from './appState';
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
  LEGACY_DEXIE_INTERNAL_IDB,
  legacyLokiFileExists,
  legacyLokiSignature,
  legacyPlainDatabases,
  legacyPlainHoldsRecords,
} from './legacy/names';
import { streamLegacy, type LegacySource } from './legacy/reader';
import {
  legacyWritesSince,
  OldTabsOpenError,
  oldTabsMayBeOpen,
  waitForNoOldTabs,
} from './oldTabs';
import {
  DamagedDatabaseError,
  deleteRowStore,
  RowStore,
  rowStoreIdbName,
  WrongPasswordError,
} from './rowStore';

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
const MAX_VERIFY_ATTEMPTS = 3;
const LEGACY_KEPT_MS = 30 * 24 * 60 * 60 * 1000;
const LEGACY_KEPT_STARTS = 5;
export const START_LOCK = 'mere-start';

export type AppDatabase = RxDatabase<DatabaseCollections>;
type Copy = { mode: Mode; slot: Slot };

const ALL_COPIES: Copy[] = [
  { mode: 'plain', slot: 0 },
  { mode: 'plain', slot: 1 },
  { mode: 'encrypted', slot: 0 },
  { mode: 'encrypted', slot: 1 },
];
const copyId = (copy: Copy): CopyId => `${copy.mode}:${copy.slot}`;
const sameCopy = (a: Copy, b: Copy) => a.mode === b.mode && a.slot === b.slot;
const nameOf = (copy: Copy) =>
  (copy.mode === 'plain' ? DATABASE_NAME : ENCRYPTED_DATABASE_NAME) +
  (copy.slot ? '_b' : '');
const copyNamed = (name: string) =>
  ALL_COPIES.find((copy) => nameOf(copy) === name);
const plainIdbPrefix = (name: string) => `rxdb-dexie-${name}--`;
const activeCopy = (state: AppState): Copy => ({
  mode: state.mode,
  slot: state.slot ?? 0,
});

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

export class OldCopyLeftError extends Error {
  constructor(public readonly reason: unknown) {
    super(`an old copy could not be deleted: ${(reason as Error)?.message}`);
    this.name = 'OldCopyLeftError';
  }
}

export type OpenHooks = {
  onOldTabs?: (count: number) => void;
  onCopied?: (count: number) => void;
};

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
  copy: Copy,
  password: string | undefined,
  createNew: boolean,
): Promise<AppDatabase | undefined> {
  if (copy.mode === 'plain') {
    return create(nameOf(copy), getRxStorageDexie(), true);
  }
  const store = await RowStore.open(nameOf(copy), password ?? '', {
    create: createNew,
  });
  return store && overRowStore(store);
}

async function openOrCreateCopy(copy: Copy, password: string | undefined) {
  const db = await openCopy(copy, password, true);
  if (!db) throw new Error(`could not create ${nameOf(copy)}`);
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

export async function collectionCounts(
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

export const legacyExists = (mode: Mode) =>
  mode === 'plain'
    ? idbExists(LEGACY_DEXIE_INTERNAL_IDB)
    : legacyLokiFileExists();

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

export async function legacyIntact(
  legacy: NonNullable<AppState['legacy']>,
): Promise<boolean> {
  const current = await legacyFingerprint(legacy.mode);
  if (current === legacy.fingerprint) return true;
  if (legacy.mode !== 'plain' || current === 'none') return false;
  const databases = (fingerprint: string) =>
    fingerprint.split(/\|(?=rxdb-dexie-)/);
  const copied = new Set(databases(legacy.fingerprint));
  return databases(current).every((part) => copied.has(part));
}

async function legacyUnchanged(state: AppState | undefined): Promise<boolean> {
  return state?.legacy?.mode === 'plain' && (await legacyIntact(state.legacy));
}

export async function selectedMode(previousSetting: boolean): Promise<Mode> {
  return (
    (await readAppState())?.mode ?? (previousSetting ? 'encrypted' : 'plain')
  );
}

// Opens the user's database at startup, one tab at a time.
// Finishes or undoes any interrupted change before opening, and copies
// RxDB 13 records on the first start after an update.
export function openAppDatabase(
  password: string | undefined,
  hooks: OpenHooks = {},
): Promise<AppDatabase> {
  return navigator.locks.request(START_LOCK, async () => {
    const db = await start(password, hooks);
    await retireLegacy(db).catch(console.error);
    return db;
  }) as unknown as Promise<AppDatabase>;
}

// Deletes the RxDB 13 copy once it is 30 days and five starts old.
// Keeps it whenever it might hold records the new database lacks.
async function retireLegacy(db: AppDatabase): Promise<void> {
  const state = await readAppState();
  const legacy = state?.legacy;
  if (!legacy?.movedAt || state?.phase !== 'ready' || state.cleanup.length)
    return;
  if (damagedRecords(db) > 0 || !(await hasDocuments(db))) return;

  const starts = (legacy.starts ?? 0) + 1;
  if (starts <= LEGACY_KEPT_STARTS) {
    await writeAppState({ ...state, legacy: { ...legacy, starts } });
  }
  if (starts < LEGACY_KEPT_STARTS) return;
  if (Date.now() - legacy.movedAt < LEGACY_KEPT_MS) return;
  if (await oldTabsMayBeOpen()) return;
  if (!(await legacyIntact(legacy))) return;

  if (legacy.mode === 'plain') await deleteLegacyPlain();
  else await deleteLegacyLokiFile();
  await writeAppState({ ...state, legacy: undefined });
}

async function start(
  password: string | undefined,
  hooks: OpenHooks,
): Promise<AppDatabase> {
  const mode: Mode = password === undefined ? 'plain' : 'encrypted';
  let state = await readAppState();
  if (state && state.mode !== mode) throw new ModeChangedError();
  const active: Copy = state ? activeCopy(state) : { mode, slot: 0 };

  if (state?.cleanup.length) {
    let verified: AppDatabase | undefined;
    if (state.verify) {
      let db: AppDatabase | undefined;
      let complete = false;
      try {
        db = await openCopy(active, password, false);
        complete = !!db && (await holdsCounts(db, state.verify));
      } catch (e) {
        if (db) await closeDatabase(db);
        db = undefined;
        if (e instanceof WrongPasswordError) throw e;
        console.error(e);
        const attempts = state.attempts + 1;
        if (
          !(e instanceof DamagedDatabaseError) &&
          attempts < MAX_VERIFY_ATTEMPTS
        ) {
          await writeAppState({ ...state, attempts });
          throw e;
        }
      }
      if (!db || !complete) {
        if (db) await closeDatabase(db);
        const previous = state.previous ?? active;
        await writeAppState({
          mode: previous.mode,
          slot: previous.slot,
          phase: 'ready',
          attempts: 0,
          legacy: state.legacy,
          cleanup: [copyId(active)],
        });
        throw new ModeChangeLostError();
      }
      verified = db;
      // Clear verify/previous durably before deleting cleanup so a mid-delete crash cannot roll back to a half-deleted copy.
      state = {
        ...state,
        attempts: 0,
        verify: undefined,
        previous: undefined,
      };
      await writeAppState(state);
    }
    const postponed: Cleanup[] = [];
    try {
      for (const what of state.cleanup) {
        if (what === 'legacy-plain') {
          // Check oldTabsMayBeOpen before legacyUnchanged so no old tab can write between fingerprint check and delete.
          if (await oldTabsMayBeOpen()) {
            postponed.push(what);
            continue;
          }
          if (await legacyUnchanged(state)) {
            await deleteLegacyPlain();
            state = { ...state, legacy: undefined };
          }
          continue;
        }
        const copy = ALL_COPIES.find((c) => copyId(c) === what);
        if (copy && !sameCopy(copy, active)) await deleteCopy(copy);
      }
    } catch (e) {
      if (verified) await closeDatabase(verified);
      throw new OldCopyLeftError(e);
    }
    state = { ...state, cleanup: postponed };
    await writeAppState(state);
    if (verified) return verified;
  } else if (state?.phase === 'ready') {
    // Delete any unreferenced copy left by an interrupted mode change (may be plaintext).
    for (const copy of ALL_COPIES) {
      if (!sameCopy(copy, active) && (await copyExists(copy))) {
        await deleteCopy(copy);
      }
    }
  }
  if (state?.phase === 'ready') return openOrCreateCopy(active, password);
  if (!state) {
    const ready: AppState = { mode, phase: 'ready', attempts: 0, cleanup: [] };
    if (await copyExists(active)) {
      const db = await openCopy(active, password, false);
      if (db && (await hasDocuments(db))) {
        await writeAppState(ready);
        return db;
      }
      await db?.close();
    }
    if (!(await legacyExists(mode))) {
      const db = await openOrCreateCopy(active, password);
      await writeAppState(ready);
      return db;
    }
  }
  return copyLegacy(active, password, state, hooks);
}

async function copyLegacy(
  into: Copy,
  password: string | undefined,
  state: AppState | undefined,
  hooks: OpenHooks,
): Promise<AppDatabase> {
  const { mode, slot } = into;
  const attempts = state?.attempts ?? 0;
  const previous = state?.previous;
  const keepPrevious = (kept: Copy) =>
    writeAppState({
      ...kept,
      phase: 'ready',
      attempts: 0,
      legacy: state?.legacy,
      cleanup: [],
    });
  if (attempts >= MAX_ATTEMPTS) {
    if (!previous) throw new UpdateFailedError();
    await keepPrevious(previous);
    throw new ModeChangeLostError();
  }
  await waitForNoOldTabs(hooks.onOldTabs ?? (() => undefined));
  if (state && !(await legacyHolds(mode))) {
    if (previous) {
      await keepPrevious(previous);
      throw new ModeChangeLostError();
    }
    const other: Mode = mode === 'plain' ? 'encrypted' : 'plain';
    if (await legacyHolds(other)) {
      await deleteCopy(into);
      await writeAppState({
        mode: other,
        phase: 'copying',
        attempts: 0,
        cleanup: [],
      });
      throw new ModeChangedError();
    }
  }
  const source: LegacySource =
    password === undefined
      ? { encrypted: false }
      : { encrypted: true, password };
  // Decrypt before mutating state or deleting into, so a wrong password changes nothing.
  const legacy = await streamLegacy(source, databaseCollections as any).catch(
    async (e) => {
      if (state && previous && e?.name === 'LegacyPasswordError')
        await writeAppState({ ...state, attempts: attempts + 1 });
      else if (previous) await keepPrevious(previous);
      throw e;
    },
  );
  console.debug('storage: copying the records from before the update');
  const startedAt = Date.now();
  // Use legacy.signature from the decrypted file so a save before startedAt is still detected.
  const fingerprint = legacy.signature ?? (await legacyFingerprint(mode));
  const copying: AppState = {
    mode,
    slot,
    phase: 'copying',
    attempts,
    legacy: state?.legacy,
    cleanup: [],
    previous,
  };
  await writeAppState({ ...copying, attempts: attempts + 1 });
  await deleteCopy(into);
  const db = await openOrCreateCopy(into, password);
  try {
    const copied = await copyInto(db, legacy.batches, hooks.onCopied);
    if (previous && copied === 0) {
      throw new Error('the older copy holds no records');
    }
    await flushDatabase(db);
    if (
      legacyWritesSince(startedAt) ||
      (await legacyFingerprint(mode)) !== fingerprint
    ) {
      throw new OldTabsOpenError();
    }
    await writeAppState({
      mode,
      slot,
      phase: 'ready',
      attempts: 0,
      legacy: { mode, fingerprint, movedAt: Date.now() },
      cleanup: previous ? [copyId(previous)] : [],
    });
    console.debug(`storage: copied and verified ${copied} records`);
    if (!previous) return db;
  } catch (e) {
    await closeDatabase(db);
    if (e instanceof OldTabsOpenError) {
      // Revert attempts increment; open old tabs are not a device failure.
      await writeAppState(copying);
      throw e;
    }
    if (previous) {
      await keepPrevious(previous);
      throw e;
    }
    if (attempts + 1 >= MAX_ATTEMPTS) throw new UpdateFailedError(e);
    throw e;
  }
  try {
    await deleteCopy(previous);
    const done = await readAppState();
    if (done) await writeAppState({ ...done, cleanup: [] });
    return db;
  } catch (e) {
    await closeDatabase(db);
    throw new OldCopyLeftError(e);
  }
}

// Builds the empty database for changing encryption;
// createReplacementDatabase does it for backups. After commitDatabase,
// finishModeChange (or next start for backups or interrupted changes)
// checks it and deletes the old one.
export async function createOtherModeDatabase(
  password: string | undefined,
): Promise<AppDatabase> {
  const copy: Copy = {
    mode: password === undefined ? 'plain' : 'encrypted',
    slot: 0,
  };
  await deleteCopy(copy);
  return openOrCreateCopy(copy, password);
}

export async function assertSelected(db: AppDatabase): Promise<void> {
  const state = await readAppState();
  if (state && nameOf(activeCopy(state)) !== db.name) {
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
  if (copy.mode === 'plain') return openOrCreateCopy(copy, undefined);
  const rows = rowStores.get(current.name);
  if (!rows) throw new Error(`${current.name} is not open`);
  return overRowStore(await RowStore.createLike(rows.store, nameOf(copy)));
}

export function finishModeChange(password: string | undefined): Promise<void> {
  return navigator.locks.request(START_LOCK, async () => {
    await closeDatabase(await start(password, {}));
  }) as unknown as Promise<void>;
}

export async function syncDatabase(db: AppDatabase) {
  // Plain Dexie reads directly from IndexedDB; only encrypted rowStores can lag.
  await rowStores.get(db.name)?.storage.sync();
}

export async function commitDatabase(
  target: AppDatabase,
  counts: Record<string, number>,
): Promise<void> {
  const copy = copyNamed(target.name);
  if (!copy) throw new Error(`${target.name} is not a stored copy`);
  const state = await readAppState();
  const previous: Copy = state
    ? activeCopy(state)
    : { mode: copy.mode === 'plain' ? 'encrypted' : 'plain', slot: 0 };
  const cleanup: Cleanup[] = [copyId(previous)];
  // Only delete legacy plaintext when encrypting an unmodified copy of it.
  if (
    copy.mode === 'encrypted' &&
    previous.mode === 'plain' &&
    (await legacyUnchanged(state))
  ) {
    cleanup.push('legacy-plain');
  }
  await writeAppState({
    mode: copy.mode,
    slot: copy.slot,
    phase: 'ready',
    attempts: 0,
    legacy: state?.legacy,
    cleanup,
    verify: counts,
    previous,
  });
}
