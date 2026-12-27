/* eslint-disable @typescript-eslint/no-explicit-any */
// Moves a user's records from the previous release (RxDB 13) into the new
// database once during an update, without losing any. Keeps the old
// database until a later start confirms the new one works and the old one
// has not changed.

import { databaseCollections } from '../collections';
import { copyInto } from '../copyInto';
import {
  closeDatabase,
  damagedRecordCount,
  deleteDatabase,
  flushDatabase,
  openOrCreateDatabase,
  type AppDatabase,
} from '../database';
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
import { streamRxDb13Records } from './reader';

const MAX_ATTEMPTS = 2;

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

export async function rxDb13Fingerprint(mode: EncryptionMode): Promise<string> {
  if (mode === 'encrypted') return (await rxDb13LokiSignature()) ?? 'none';
  const databaseSummaries: string[] = [];
  for (const name of await rxDb13PlainDatabases()) {
    const summary = await new Promise<string>((resolve) => {
      const req = indexedDB.open(name);
      req.onerror = () => resolve('unreadable');
      req.onsuccess = () => {
        const idb = req.result;
        const stores = [RXDB13_DOCS_STORE, RXDB13_DELETED_DOCS_STORE].filter(
          (store) => idb.objectStoreNames.contains(store),
        );
        if (!stores.length) {
          idb.close();
          return resolve('empty');
        }
        const tx = idb.transaction(stores);
        const counts = stores.map((store) => tx.objectStore(store).count());
        // Counts miss in-place edits; RxDB 13's [_meta.lwt+id] index advances on every write.
        const newest = stores.map((store) => {
          const objectStore = tx.objectStore(store);
          return objectStore.indexNames.contains(LAST_WRITE_INDEX)
            ? objectStore.index(LAST_WRITE_INDEX).openKeyCursor(null, 'prev')
            : undefined;
        });
        tx.oncomplete = () => {
          idb.close();
          resolve(
            stores
              .map(
                (_, index) =>
                  `${counts[index].result}@${(newest[index]?.result?.key as unknown[] | undefined)?.[0] ?? null}`,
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
    databaseSummaries.push(`${name}:${summary}`);
  }
  return databaseSummaries.join('|') || 'none';
}

export async function rxDb13DatabaseUnchanged(
  copiedDatabase: RxDb13Database,
): Promise<boolean> {
  const current = await rxDb13Fingerprint(copiedDatabase.mode);
  if (current === copiedDatabase.fingerprint) return true;
  if (copiedDatabase.mode !== 'plain' || current === 'none') return false;
  const databases = (fingerprint: string) =>
    fingerprint.split(/\|(?=rxdb-dexie-)/);
  const copiedSummaries = new Set(databases(copiedDatabase.fingerprint));
  return databases(current).every((summary) => copiedSummaries.has(summary));
}

export async function copyRxDb13Records(
  credentials: DatabaseCredentials,
  state: Extract<StorageState, { phase: 'copying' }> | undefined,
  onProgress: OnProgress,
): Promise<AppDatabase> {
  const { mode } = credentials;
  const targetId: DatabaseId = { mode, slot: state?.slot ?? 0 };
  const attempts = state?.attempts ?? 0;
  if (attempts >= MAX_ATTEMPTS) throw new UpdateFailedError();
  await waitForNoOldTabs((tabs) =>
    onProgress(
      tabs > 0 ? { name: 'waiting-for-tabs', tabs } : { name: 'starting' },
    ),
  );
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
  // Read the old records first so a wrong password fails before anything is changed or deleted.
  const rxDb13Records = await streamRxDb13Records(
    credentials,
    databaseCollections as any,
  );
  console.debug('storage: copying the records from before the update');
  // Identify the exact old file that was read so a later save by an old tab is noticed.
  const fingerprint =
    rxDb13Records.signature ?? (await rxDb13Fingerprint(mode));
  await updateStorageState({ type: 'COPY_STARTED', mode });
  await deleteDatabase(targetId);
  const db = await openOrCreateDatabase(targetId.slot, credentials);
  try {
    const copiedCount = await copyInto(db, rxDb13Records.batches, (copied) =>
      onProgress({ name: 'copying', copied }),
    );
    await flushDatabase(db);
    if ((await rxDb13Fingerprint(mode)) !== fingerprint) {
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
      // An open old tab is not a failed copy, so do not count this try toward the attempt limit.
      await updateStorageState({ type: 'COPY_POSTPONED' });
      throw e;
    }
    if (attempts + 1 >= MAX_ATTEMPTS) throw new UpdateFailedError(e);
    throw e;
  }
}

async function hasRecords(db: AppDatabase) {
  const counts = await Promise.all(
    Object.values(db.collections).map(
      (collection: any) => collection.count().exec() as Promise<number>,
    ),
  );
  return counts.some((count) => count > 0);
}

// Deletes the RxDB 13 copy on the first start after the copy, once the new
// database opens with records.
// Keeps it, with no time limit, whenever it might hold records the new database
// lacks.
export async function deleteRxDb13DatabaseIfSafe(
  db: AppDatabase,
): Promise<void> {
  const state = await readStorageState();
  if (state?.phase !== 'ready' || !state.rxDb13Database) return;
  const { rxDb13Database } = state;
  if (damagedRecordCount(db) > 0 || !(await hasRecords(db))) return;

  if (await oldTabsMayBeOpen()) return;
  if (!(await rxDb13DatabaseUnchanged(rxDb13Database))) return;

  if (rxDb13Database.mode === 'plain') await deleteRxDb13Plain();
  else await deleteRxDb13LokiFile();
  await updateStorageState({ type: 'RXDB13_DELETED' });
}
