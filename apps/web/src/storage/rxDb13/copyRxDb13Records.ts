/* eslint-disable @typescript-eslint/no-explicit-any */
// RxDB 17 cannot open RxDB 13's databases. Startup uses this module to copy
// old records into a new database and clean up the old copy later.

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

export class EncryptionModeChangedError extends Error {
  constructor() {
    super('the encryption setting changed in another tab');
    this.name = 'EncryptionModeChangedError';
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
 * Checks whether the old RxDB 13 data still matches what was copied, in case an older tab or rollback modified it.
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
 * Called during startup to copy RxDB 13 records into slot 0 of the new database.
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
  // Read the old records before modifying storage state or targetId so a wrong password fails cleanly.
  const rxDb13Records = await streamRxDb13Records(
    credentials,
    collectionSpecs,
  ).catch((e) => {
    throw e instanceof RxDb13PasswordError ? e : new UpdateFailedError(e);
  });
  console.debug('storage: copying the records from before the update');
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
      // Don't count an old-tab interruption toward the attempt limit.
      await updateStorageState({ type: 'COPY_POSTPONED' });
      throw e;
    }
    if (attempts + 1 >= MAX_ATTEMPTS) {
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
 * Called on startup after the new database opens to remove old RxDB 13 data once it is safe to delete.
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
