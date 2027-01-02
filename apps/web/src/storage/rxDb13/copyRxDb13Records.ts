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
  deleteRxDb13Database,
  rxDb13LokiFileExists,
  rxDb13LokiSignature,
  rxDb13PlainDatabases,
  rxDb13PlainHasRecords,
} from './rxDb13Databases';
import { RxDb13PasswordError, streamRxDb13Records } from './reader';

const MAX_ATTEMPTS = 2;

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

export async function rxDb13DatabaseUnchanged(
  copiedDatabase: RxDb13Database,
): Promise<boolean> {
  const current = await rxDb13Fingerprint(copiedDatabase.mode);
  return Object.entries(current).every(
    ([name, summary]) =>
      summary !== UNREADABLE && copiedDatabase.fingerprint[name] === summary,
  );
}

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
 * Deletes any existing slot 0 database of `credentials.mode`, then copies
 * RxDB 13 records into it while leaving the RxDB 13 copy intact. It waits for
 * open tabs on the previous release to close first and sets storage state to
 * `ready` once the copy is verified.
 *
 * @param credentials Mode, with the password when encrypted, for reading
 * RxDB 13 records and opening the new slot 0 database.
 * @param state Saved copying state from an earlier unfinished attempt, or
 * `undefined` on the first attempt.
 * @param onProgress Receives progress updates while waiting for old tabs and
 * copying records.
 * @returns Resolves to the open slot 0 database holding the copied records.
 * @throws `EncryptionModeChangedError` If RxDB 13 records exist only in the
 * other encryption mode.
 * @throws `RxDb13PasswordError` If the password cannot decrypt encrypted
 * RxDB 13 records.
 * @throws `OldTabChangedRecordsError` If an old tab changes RxDB 13 records
 * during the copy.
 * @throws `UpdateFailedError` If the retry limit is reached, reading fails, or
 * copying fails on the last attempt.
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
  // Read before touching state or slot 0 so a wrong password fails cleanly.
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

  await deleteRxDb13Database(rxDb13Database.mode);
  await updateStorageState({ type: 'RXDB13_DELETED' });
}
