/* eslint-disable @typescript-eslint/no-explicit-any */

import { databaseCollections } from '../collections';
import { copyInto } from '../copyInto';
import {
  closeDatabase,
  collectionCounts,
  damagedRecordCount,
  deleteDatabase,
  flushDatabase,
  openDatabaseInSlot,
  type AppDatabase,
} from '../database';
import { awaitRequest, openExistingIdb } from '../idb';
import {
  OldTabChangedRecordsError,
  oldTabsMayBeOpen,
  waitForNoOldTabs,
} from '../oldTabs';
import {
  EncryptionModeChangedError,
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

const MAX_ATTEMPTS = 2;

/**
 * Tells startup to show the recovery screen instead of retrying the copy.
 */
export class UpdateFailedError extends Error {
  constructor(public readonly reason?: unknown) {
    super(
      'the records from before the update could not be copied on this device',
    );
    this.name = 'UpdateFailedError';
  }
}

export type OpeningStep =
  | { name: 'starting' }
  | { name: 'waiting-for-tabs'; tabs: number }
  | { name: 'copying'; copied: number };

export type OnProgress = (step: OpeningStep) => void;

/**
 * Checks whether pre-update RxDB 13 records exist for `mode` so startup and
 * Settings can detect leftover copies. For `'encrypted'`, only checks that the
 * Loki file exists.
 */
export const rxDb13HasRecords = (mode: EncryptionMode) =>
  mode === 'plain' ? rxDb13PlainHasRecords() : rxDb13LokiFileExists();

const LAST_WRITE_INDEX = '[_meta.lwt+id]';

const UNREADABLE = 'unreadable';
const MISSING = 'missing';

async function summarizeDatabase(name: string): Promise<string> {
  const idb = await openExistingIdb(name);
  if (!idb) {
    return MISSING;
  }
  try {
    const summaries: string[] = [];
    for (const storeName of [RXDB13_DOCS_STORE, RXDB13_DELETED_DOCS_STORE]) {
      if (!idb.objectStoreNames.contains(storeName)) {
        continue;
      }
      const store = idb.transaction(storeName).objectStore(storeName);
      const count = await awaitRequest(store.count());
      // Check the latest write timestamp too, since in-place edits don't change the count.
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
 * Checks that any remaining RxDB 13 data still matches what was copied,
 * treating already-deleted databases as unchanged. Called before deleting old
 * records and by Settings status checks so records modified by an older tab
 * after the copy are not silently lost.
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
 * If RxDB 13 records exist only in the other mode, deletes the incomplete
 * slot 0 database, saves the other mode in storage state, and throws
 * `EncryptionModeChangedError`.
 */
async function throwIfRecordsAreInOtherMode(mode: EncryptionMode) {
  const otherMode: EncryptionMode = mode === 'plain' ? 'encrypted' : 'plain';
  const isInOtherMode =
    !(await rxDb13HasRecords(mode)) && (await rxDb13HasRecords(otherMode));
  if (isInOtherMode) {
    await deleteDatabase({ mode, slot: 0 });
    await updateStorageState({ type: 'COPY_SOURCE_CHANGED', mode: otherMode });
    throw new EncryptionModeChangedError();
  }
}

async function copyAndVerify(
  db: AppDatabase,
  records: Awaited<ReturnType<typeof streamRxDb13Records>>,
  rxDb13Database: RxDb13Database,
  onProgress: OnProgress,
) {
  const copiedCount = await copyInto(db, records, (copied) =>
    onProgress({ name: 'copying', copied }),
  );
  await flushDatabase(db);
  const fingerprint = await rxDb13Fingerprint(rxDb13Database.mode);
  if (!isSameFingerprint(fingerprint, rxDb13Database.fingerprint)) {
    throw new OldTabChangedRecordsError();
  }
  await updateStorageState({ type: 'COPY_FINISHED', rxDb13Database });
  console.debug(`storage: copied and verified ${copiedCount} records`);
}

/**
 * Copies pre-update RxDB 13 records into slot 0 during startup, replacing any
 * incomplete slot 0 database without deleting the RxDB 13 records.
 *
 * Starting the copy (including an interrupted one) counts as an attempt.
 * Throws `EncryptionModeChangedError` if RxDB 13 records exist only in the
 * other mode, `RxDb13PasswordError` on a wrong password,
 * `OldTabChangedRecordsError` if an old tab modifies the source during the
 * copy, or `UpdateFailedError` on a pre-copy read error, when `MAX_ATTEMPTS`
 * was already reached, or on the last allowed attempt. Errors from opening the
 * new database, or from any copy attempt before the last allowed one, are
 * rethrown as they are.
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
  const isLastAttempt = attempts + 1 === MAX_ATTEMPTS;

  await waitForNoOldTabs((tabs) => {
    const step: OpeningStep =
      tabs > 0 ? { name: 'waiting-for-tabs', tabs } : { name: 'starting' };
    onProgress(step);
  });
  onProgress({ name: 'starting' });
  await throwIfRecordsAreInOtherMode(mode);

  const fingerprint = await rxDb13Fingerprint(mode);
  // Start the read before touching storage state or slot 0 so a wrong
  // password fails cleanly.
  const rxDb13Records = await streamRxDb13Records(
    credentials,
    databaseCollections,
  ).catch((e) => {
    throw e instanceof RxDb13PasswordError ? e : new UpdateFailedError(e);
  });

  console.debug('storage: copying the records from before the update');
  await updateStorageState({ type: 'COPY_STARTED', mode });
  await deleteDatabase(targetId);
  const db = await openDatabaseInSlot(targetId.slot, credentials);
  try {
    await copyAndVerify(db, rxDb13Records, { mode, fingerprint }, onProgress);
    return db;
  } catch (e) {
    await closeDatabase(db);
    if (e instanceof OldTabChangedRecordsError) {
      await updateStorageState({ type: 'COPY_POSTPONED' });
      throw e;
    }
    if (isLastAttempt) {
      throw new UpdateFailedError(e);
    }
    throw e;
  }
}

async function hasRecords(db: AppDatabase) {
  const counts = await collectionCounts(db);
  return Object.values(counts).some((count) => count > 0);
}

/**
 * Permanently deletes pre-update RxDB 13 records once the new database is
 * ready. Aborts if the new database has no records or any damaged records, an
 * older-version tab may be open, or the old data changed since it was copied.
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
