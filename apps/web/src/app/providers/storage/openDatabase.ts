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
  deleteLegacyPlain,
  LEGACY_DEXIE_INTERNAL_IDB,
  legacyLokiFileExists,
  legacyLokiSignature,
  legacyPlainDatabases,
} from './legacy/names';
import { streamLegacy, type LegacySource } from './legacy/reader';
import {
  legacyWritesSince,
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

if (process.env.NODE_ENV === 'development') {
  addRxPlugin(RxDBDevModePlugin);
}
addRxPlugin(RxDBUpdatePlugin);
addRxPlugin(RxDBMigrationSchemaPlugin);
addRxPlugin(RxDBJsonDumpPlugin);
addRxPlugin(RxDBQueryBuilderPlugin);
addRxPlugin(RxDBRerunFailedQueryPlugin);

/**
 * New names: the previous storage format lives under `mere_db`, and nothing
 * of this format may ever open it (Dexie 4 rewrites RxDB 13 stores in place,
 * which locks the previous release out of its own data).
 *
 * Each mode has two names, slot 0 and slot 1. One copy (a mode and a slot) is
 * the active one, named by the app state record. A backup import builds the
 * replacement in the other slot of the same mode, an encryption change in
 * slot 0 of the other mode; either becomes active only by a durable write
 * of the record, so there is always one complete, selected copy.
 */
export const DATABASE_NAME = 'mere_db_v2';
export const ENCRYPTED_DATABASE_NAME = 'mere_db_v2_encrypted';
const MAX_ATTEMPTS = 2;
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

/** The copy of pre-upgrade data failed or was interrupted too often; the user chooses what happens next. */
export class UpdateFailedError extends Error {
  constructor(public readonly reason?: unknown) {
    super(
      'the records from before the update could not be moved on this device',
    );
    this.name = 'UpdateFailedError';
  }
}

/** The durable record selects another mode than the caller asked for. Reload and start from the record. */
export class ModeChangedError extends Error {
  constructor() {
    super('the encryption setting changed in another tab');
    this.name = 'ModeChangedError';
  }
}

/**
 * A crash lost the copy an encryption change or a backup import had
 * selected; the previous copy is selected again. Reload.
 */
export class ModeChangeLostError extends Error {
  constructor() {
    super('the last change did not survive a crash; it was undone');
    this.name = 'ModeChangeLostError';
  }
}

export type OpenHooks = {
  /** tabs still on the previous release; 0 once they are gone */
  onOldTabs?: (count: number) => void;
  /** documents copied so far from the pre-upgrade data */
  onCopied?: (count: number) => void;
};

// The encrypted databases this tab has open, by database name.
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
    // Tabs share data through the rows on disk, not through RxDB.
    const db = await create(store.name, storage, false);
    rowStores.set(store.name, { store, storage });
    return db;
  } catch (e) {
    storage.stop();
    store.close();
    throw e;
  }
}

/** @returns undefined when the copy is encrypted, does not exist and `createNew` is false */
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

/** Opens a copy, creating it when it does not exist. */
async function openOrCreateCopy(copy: Copy, password: string | undefined) {
  const db = await openCopy(copy, password, true);
  if (!db) throw new Error(`could not create ${nameOf(copy)}`);
  return db;
}

/** Records of an encrypted database that could not be read. */
export const damagedRecords = (db: AppDatabase) =>
  rowStores.get(db.name)?.store.stats.damagedRecords ?? 0;

/** Makes every acknowledged write durable; call before deleting the source of a copy. */
export async function flushDatabase(db: AppDatabase) {
  const rows = rowStores.get(db.name);
  if (rows) return rows.store.flush();
  // RxDB's Dexie storage writes with the browser's default durability, which may be relaxed, and has no
  // option for it. A strict commit puts every earlier write of the same IndexedDB database on disk, so
  // make one in each, in the attachments table (Mere stores no attachments).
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

/** Closes a database and deletes everything it stored. */
export async function destroyDatabase(db: AppDatabase) {
  const rows = rowStores.get(db.name);
  await db.remove();
  if (rows) {
    rows.storage.stop();
    await rows.store.destroy();
    rowStores.delete(db.name);
  }
}

/** Closes a database and, for an encrypted one, its row store. Deletes nothing. */
export async function closeDatabase(db: AppDatabase) {
  await db.close().catch(() => undefined);
  const rows = rowStores.get(db.name);
  if (rows) {
    rows.storage.stop();
    rows.store.close();
    rowStores.delete(db.name);
  }
}

/** Deletes one stored copy; nothing may have it open. */
async function deleteCopy(copy: Copy) {
  const name = nameOf(copy);
  if (copy.mode === 'encrypted') return deleteRowStore(name);
  // RxDB's Dexie storage keeps one IndexedDB database per collection, all under this prefix.
  const listed = await indexedDB.databases?.().catch(() => undefined);
  if (listed) {
    for (const { name: idb } of listed) {
      if (idb?.startsWith(plainIdbPrefix(name))) await deleteIdb(idb);
    }
    return;
  }
  const db = await create(name, getRxStorageDexie(), true);
  await db.remove();
}

/** Deletes every stored copy of a mode; nothing may have one open. */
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

const LAST_WRITE_INDEX = '[_meta.lwt+id]';

/** Cheap to compute, and different after any write the previous release makes to its data. */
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
        // RxDB 13 indexes every document by its last write time; the newest entry moves on any
        // insert or edit, which the counts alone would not show.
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
                  `${counts[i].result}@${JSON.stringify(newest[i]?.result?.key ?? null)}`,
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

/** True when the unencrypted pre-upgrade data was copied and nothing has written to it since. */
async function legacyUnchanged(state: AppState | undefined): Promise<boolean> {
  return (
    state?.legacy?.mode === 'plain' &&
    state.legacy.fingerprint === (await legacyFingerprint('plain'))
  );
}

/** The mode this device runs in: the durable record, or on a first start the previous release's setting. */
export async function selectedMode(previousSetting: boolean): Promise<Mode> {
  return (
    (await readAppState())?.mode ?? (previousSetting ? 'encrypted' : 'plain')
  );
}

/**
 * Opens the database this device runs on. On the first start after the
 * upgrade it copies the pre-upgrade data into it first; that data is never
 * changed. One tab at a time runs this, so a second tab finds the work done.
 *
 * What a start does, by the state it finds (see AppState):
 * - the record names another mode than asked for: throw ModeChangedError.
 * - an encryption change or backup import is waiting to be finished: check
 *   the selected copy, then delete the copies it replaced; if the check
 *   fails, select the previous copy again and throw ModeChangeLostError.
 * - ready: delete any other copy (no record selected it), and open.
 * - copying: delete the partial copy and copy again, unless that already
 *   failed MAX_ATTEMPTS times; then throw UpdateFailedError.
 * - no record, the database holds documents: keep them. Never delete without
 *   proof of a partial copy.
 * - no record, pre-upgrade data exists: copy it.
 * - no record, nothing exists: a new install.
 *
 * @throws WrongPasswordError, LegacyPasswordError, DamagedDatabaseError,
 * UpdateFailedError, OldTabsOpenError, ModeChangedError, ModeChangeLostError
 */
export function openAppDatabase(
  password: string | undefined,
  hooks: OpenHooks = {},
): Promise<AppDatabase> {
  return navigator.locks.request(START_LOCK, () =>
    start(password, hooks),
  ) as unknown as Promise<AppDatabase>;
}

async function start(
  password: string | undefined,
  hooks: OpenHooks,
): Promise<AppDatabase> {
  const mode: Mode = password === undefined ? 'plain' : 'encrypted';
  let state = await readAppState();
  // Another tab changed the mode while this one waited; the caller's screen is for the old one.
  if (state && state.mode !== mode) throw new ModeChangedError();
  const active: Copy = state ? activeCopy(state) : { mode, slot: 0 };

  if (state?.cleanup.length) {
    let verified: AppDatabase | undefined;
    if (state.verify) {
      // A change selected this copy; prove it survived before what it replaced is deleted.
      // A copy that cannot be opened at all (damaged) fails the check like one that lost documents.
      const db = await openCopy(active, password, false).catch((e) => {
        if (e instanceof WrongPasswordError) throw e;
        console.error(e);
        return undefined;
      });
      if (!db || !(await holdsCounts(db, state.verify))) {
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
      // From here on the previous copy is being deleted, so there must be no way back to it.
      state = { ...state, verify: undefined, previous: undefined };
      await writeAppState(state);
    }
    // Listed by the write that made them obsolete, so that write is already durable.
    const postponed: Cleanup[] = [];
    try {
      for (const what of state.cleanup) {
        if (what === 'legacy-plain') {
          // A previous-release tab could still write to it: try again at a later start.
          // Checked second, so nothing can change it between this check and the delete.
          if (await oldTabsMayBeOpen()) {
            postponed.push(what);
            continue;
          }
          if (await legacyUnchanged(state)) await deleteLegacyPlain();
          continue;
        }
        const copy = ALL_COPIES.find((c) => copyId(c) === what);
        if (copy && !sameCopy(copy, active)) await deleteCopy(copy);
      }
    } catch (e) {
      // The list stays, so the next start finishes it.
      if (verified) await closeDatabase(verified);
      throw e;
    }
    state = { ...state, cleanup: postponed };
    await writeAppState(state);
    if (verified) return verified;
  } else if (state?.phase === 'ready') {
    // A change that was interrupted before it was recorded leaves a copy no record selected; for an
    // encrypted user that copy can be plaintext.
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
  if (attempts >= MAX_ATTEMPTS) throw new UpdateFailedError();
  await waitForNoOldTabs(hooks.onOldTabs ?? (() => undefined));
  const source: LegacySource =
    password === undefined
      ? { encrypted: false }
      : { encrypted: true, password };
  // A wrong password fails here, before anything is written.
  const legacy = await streamLegacy(source, databaseCollections as any);
  console.debug('storage: copying the records from before the update');
  const startedAt = Date.now();
  // For an encrypted user: of the very file that was decrypted, not of a later save.
  const fingerprint = legacy.signature ?? (await legacyFingerprint(mode));
  const copying: AppState = {
    mode,
    slot,
    phase: 'copying',
    attempts,
    cleanup: [],
  };
  await writeAppState({ ...copying, attempts: attempts + 1 });
  await deleteCopy(into);
  const db = await openOrCreateCopy(into, password);
  try {
    const copied = await copyInto(db, legacy.batches, hooks.onCopied);
    await flushDatabase(db);
    // A previous-release tab that could not be seen as open may still have written or saved.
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
      legacy: { mode, fingerprint },
      cleanup: [],
    });
    console.debug(`storage: copied and verified ${copied} records`);
    return db;
  } catch (e) {
    // The state stays "copying", so the next start begins again from the untouched pre-upgrade data.
    await closeDatabase(db);
    if (e instanceof OldTabsOpenError) {
      // Not a failure of this device: do not count it towards the recovery screen.
      await writeAppState(copying);
      throw e;
    }
    if (attempts + 1 >= MAX_ATTEMPTS) throw new UpdateFailedError(e);
    throw e;
  }
}

/**
 * Creates the empty database of the other mode for an encryption change,
 * removing what an earlier, interrupted change may have left there. Call it
 * under the exclusive tab lock.
 */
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

/**
 * Creates an empty database in the other slot of `current`'s mode, to build
 * a replacement for it (a backup import). An encrypted one is opened by the
 * same password: it gets the same header and keys. Call it under the
 * exclusive tab lock.
 */
export async function createReplacementDatabase(
  current: AppDatabase,
): Promise<AppDatabase> {
  const from = copyNamed(current.name);
  if (!from) throw new Error(`${current.name} is not a stored copy`);
  const copy: Copy = { mode: from.mode, slot: from.slot === 0 ? 1 : 0 };
  await deleteCopy(copy);
  if (copy.mode === 'plain') return openOrCreateCopy(copy, undefined);
  const rows = rowStores.get(current.name);
  if (!rows) throw new Error(`${current.name} is not open`);
  return overRowStore(await RowStore.createLike(rows.store, nameOf(copy)));
}

/** Resolves once this tab's view of the database holds everything other tabs have written. */
export async function syncDatabase(db: AppDatabase) {
  // The unencrypted storage reads from IndexedDB on every query.
  await rowStores.get(db.name)?.storage.sync();
}

/**
 * Makes `target` the selected database and lists the copy it replaces for
 * deletion, in one durable write. Until it resolves, a crash leaves the
 * previous copy selected and intact. The replaced copy is deleted at the
 * next start, once `target` is seen to hold `counts`.
 */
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
  // Pre-upgrade plaintext is listed only when encryption is turned on and it is exactly what was copied
  // from; otherwise it may hold records that exist nowhere else.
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
