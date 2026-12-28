/* eslint-disable @typescript-eslint/no-explicit-any */
// RxDB 17 cannot open RxDB 13 databases, so without this file a user's
// records would vanish after the update. On the first start after the update,
// openAppDatabase calls copyRxDb13Records to copy them into a new database.
// The old database is left in place, so nothing is lost if the copy goes
// wrong or the user goes back to the old release. On a later start,
// openAppDatabase calls deleteRxDb13DatabaseIfSafe, which deletes the old
// database only if nothing changed it since the copy.

import { collectionSpecs } from '../collections';
import { copyInto } from '../copyInto';
import {
  closeDatabase,
  collectionCounts,
  damagedRecordCount,
  deleteDatabase,
  flushDatabase,
  openDatabase,
  type AppDatabase,
} from '../database';
import { awaitRequest, openExistingIdb } from '../idb';
import {
  OldTabChangedRecordsError,
  oldTabsMayBeOpen,
  waitForNoOldTabs,
} from '../oldTabs';
import {
  readStorageState,
  updateStorageState,
  type DatabaseCredentials,
  type DatabaseId,
  type RxDb13Database,
  type EncryptionMode,
  type Fingerprint,
  type StorageState,
} from '../storageState';
import {
  RXDB13_DELETED_DOCS_STORE,
  RXDB13_DOCS_STORE,
  deleteRxDb13LokiFile,
  deleteRxDb13Plain,
  rxDb13LokiFileExists,
  rxDb13LokiSignature,
  rxDb13PlainDatabases,
  rxDb13PlainHasRecords,
} from './names';
import { RxDb13PasswordError, streamRxDb13Records } from './reader';

// Caps retries across starts so a failing or crashing copy reaches recovery.
const MAX_ATTEMPTS = 2;

/**
 * Thrown so the app shows the recovery screen instead of a general error,
 * letting the user retry, save the old records, or start empty.
 */
export class UpdateFailedError extends Error {
  constructor(public readonly reason?: unknown) {
    super(
      'the records from before the update could not be copied on this device',
    );
    this.name = 'UpdateFailedError';
  }
}

/**
 * Thrown when password protection was turned on or off in another tab or in
 * the RxDB 13 release, so this tab tried to open the wrong database. Reload the
 * page to use the current setting.
 */
export class EncryptionModeChangedError extends Error {
  constructor() {
    super('the encryption setting changed in another tab');
    this.name = 'EncryptionModeChangedError';
  }
}

// Lets the startup screen show progress while copying or waiting for tabs.
export type OpeningStep =
  | { name: 'starting' }
  | { name: 'waiting-for-tabs'; tabs: number }
  | { name: 'copying'; copied: number };

export type OnProgress = (step: OpeningStep) => void;

/**
 * Checks whether RxDB 13 records exist so startup knows whether to copy them
 * or start empty. Answers true when it cannot tell, because a wrong 'no'
 * would show the user an empty app.
 */
export const rxDb13HasRecords = (mode: EncryptionMode) =>
  mode === 'plain' ? rxDb13PlainHasRecords() : rxDb13LokiFileExists();

const LAST_WRITE_INDEX = '[_meta.lwt+id]';

// Marks an old database that Mere could not read. Mere does not delete it on
// its own, because it may hold records that were not copied.
const UNREADABLE = 'unreadable';

/** Summarizes each store's record count and newest save time to spot edits. */
async function summarizeDatabase(name: string): Promise<string> {
  const idb = await openExistingIdb(name);
  if (!idb) {
    return 'missing';
  }
  try {
    const summaries: string[] = [];
    for (const storeName of [RXDB13_DOCS_STORE, RXDB13_DELETED_DOCS_STORE]) {
      if (!idb.objectStoreNames.contains(storeName)) {
        continue;
      }
      const store = idb.transaction(storeName).objectStore(storeName);
      const count = await awaitRequest(store.count());
      // A count does not change on an in-place edit, so also read the newest
      // save time from the [_meta.lwt+id] index.
      const newest = store.indexNames.contains(LAST_WRITE_INDEX)
        ? await awaitRequest(
            store.index(LAST_WRITE_INDEX).openKeyCursor(null, 'prev'),
          )
        : null;
      const newestSaveTime = (newest?.key as unknown[] | undefined)?.[0];
      summaries.push(`${count}@${newestSaveTime ?? null}`);
    }
    return summaries.join(',');
  } finally {
    idb.close();
  }
}

/**
 * Captures a fingerprint of the RxDB 13 data so later startups can notice
 * edits made in an old tab or after a rollback and avoid deleting them.
 */
async function rxDb13Fingerprint(mode: EncryptionMode): Promise<Fingerprint> {
  if (mode === 'encrypted') {
    const signature = await rxDb13LokiSignature();
    return signature ? { file: signature } : {};
  }
  const fingerprint: Fingerprint = {};
  for (const name of await rxDb13PlainDatabases()) {
    fingerprint[name] = await summarizeDatabase(name).catch(() => UNREADABLE);
  }
  return fingerprint;
}

const isSameFingerprint = (a: Fingerprint, b: Fingerprint) =>
  Object.keys(a).length === Object.keys(b).length &&
  Object.entries(a).every(([name, summary]) => b[name] === summary);

/**
 * Checks whether the RxDB 13 data still matches the copy. Guards deletion
 * and lets the app warn the user about old records that were not copied.
 */
export async function rxDb13DatabaseUnchanged(
  copiedDatabase: RxDb13Database,
): Promise<boolean> {
  const current = await rxDb13Fingerprint(copiedDatabase.mode);
  return Object.entries(current).every(
    ([name, summary]) =>
      summary !== UNREADABLE && copiedDatabase.fingerprint[name] === summary,
  );
}

/**
 * Copies the user's RxDB 13 records into a new database, because RxDB 17 cannot
 * open the old one, and returns it open. The old records stay in place so
 * nothing is lost if the copy fails. Throws if the password is wrong, an old
 * tab changes records during the copy, or the copy fails.
 */
export async function copyRxDb13Records(
  credentials: DatabaseCredentials,
  state: Extract<StorageState, { phase: 'copying' }> | undefined,
  onProgress: OnProgress,
): Promise<AppDatabase> {
  const { mode } = credentials;
  const targetId: DatabaseId = { mode, slot: 0 };
  const attempts = state?.attempts ?? 0;
  if (attempts >= MAX_ATTEMPTS) {
    throw new UpdateFailedError();
  }
  await waitForNoOldTabs((tabs) => {
    const step: OpeningStep =
      tabs > 0 ? { name: 'waiting-for-tabs', tabs } : { name: 'starting' };
    onProgress(step);
  });
  onProgress({ name: 'starting' });
  const otherMode: EncryptionMode = mode === 'plain' ? 'encrypted' : 'plain';
  if (
    state &&
    !(await rxDb13HasRecords(mode)) &&
    (await rxDb13HasRecords(otherMode))
  ) {
    await deleteDatabase(targetId);
    await updateStorageState({ type: 'COPY_SOURCE_CHANGED', mode: otherMode });
    throw new EncryptionModeChangedError();
  }
  // Read the old records first so a wrong password fails before anything is
  // changed or deleted.
  const rxDb13Records = await streamRxDb13Records(
    credentials,
    collectionSpecs,
  ).catch((e) => {
    throw e instanceof RxDb13PasswordError ? e : new UpdateFailedError(e);
  });
  console.debug('storage: copying the records from before the update');
  // Identify the exact old file that was read so a later save by an old tab is
  // noticed.
  const fingerprint = rxDb13Records.signature
    ? { file: rxDb13Records.signature }
    : await rxDb13Fingerprint(mode);
  await updateStorageState({ type: 'COPY_STARTED', mode });
  await deleteDatabase(targetId);
  const db = await openDatabase(targetId.slot, credentials);
  try {
    const copiedCount = await copyInto(db, rxDb13Records.batches, (copied) =>
      onProgress({ name: 'copying', copied }),
    );
    await flushDatabase(db);
    if (!isSameFingerprint(await rxDb13Fingerprint(mode), fingerprint)) {
      throw new OldTabChangedRecordsError();
    }
    await updateStorageState({
      type: 'COPY_FINISHED',
      rxDb13Database: { mode, fingerprint },
    });
    console.debug(`storage: copied and verified ${copiedCount} records`);
    return db;
  } catch (e) {
    await closeDatabase(db);
    if (e instanceof OldTabChangedRecordsError) {
      // An open old tab is not a failed copy, so do not count this attempt
      // toward the attempt limit.
      await updateStorageState({ type: 'COPY_POSTPONED' });
      throw e;
    }
    if (attempts + 1 >= MAX_ATTEMPTS) {
      throw new UpdateFailedError(e);
    }
    throw e;
  }
}

// Keeps old records if the new database is empty, which may mean an error.
async function hasRecords(db: AppDatabase) {
  const counts = await collectionCounts(db);
  return Object.values(counts).some((count) => count > 0);
}

/**
 * Deletes the RxDB 13 records at startup, because they take up space and may
 * not be protected by the user's password. If Mere is not sure that the new
 * database is complete, it keeps them and checks again on the next start.
 */
export async function deleteRxDb13DatabaseIfSafe(
  db: AppDatabase,
): Promise<void> {
  const state = await readStorageState();
  if (state?.phase !== 'ready' || !state.rxDb13Database) {
    return;
  }
  const { rxDb13Database } = state;
  if (damagedRecordCount(db) > 0 || !(await hasRecords(db))) {
    return;
  }

  if (await oldTabsMayBeOpen()) {
    return;
  }
  if (!(await rxDb13DatabaseUnchanged(rxDb13Database))) {
    return;
  }

  if (rxDb13Database.mode === 'plain') {
    await deleteRxDb13Plain();
  } else {
    await deleteRxDb13LokiFile();
  }
  await updateStorageState({ type: 'RXDB13_DELETED' });
}
