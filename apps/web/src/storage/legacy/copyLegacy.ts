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
  OldTabsOpenError,
  oldTabsMayBeOpen,
  waitForNoOldTabs,
} from '../oldTabs';
import {
  readStorageState,
  updateStorageState,
  type DatabaseCredentials,
  type DatabaseId,
  type LegacyDatabase,
  type EncryptionMode,
  type StorageState,
} from '../storageState';
import {
  LEGACY_DELETED_DOCS_STORE,
  LEGACY_DOCS_STORE,
  deleteLegacyLokiFile,
  deleteLegacyPlain,
  legacyLokiFileExists,
  legacyLokiSignature,
  legacyPlainDatabases,
  legacyPlainHoldsRecords,
} from './names';
import { streamLegacy } from './reader';

const MAX_ATTEMPTS = 2;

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

export type OpeningStep =
  | { name: 'starting' }
  | { name: 'waiting-for-tabs'; tabs: number }
  | { name: 'copying'; copied: number };

export type OnProgress = (step: OpeningStep) => void;

export const legacyHolds = (mode: EncryptionMode) =>
  mode === 'plain' ? legacyPlainHoldsRecords() : legacyLokiFileExists();

const LAST_WRITE_INDEX = '[_meta.lwt+id]';

export async function legacyFingerprint(mode: EncryptionMode): Promise<string> {
  if (mode === 'encrypted') return (await legacyLokiSignature()) ?? 'none';
  const parts: string[] = [];
  for (const name of await legacyPlainDatabases()) {
    const summary = await new Promise<string>((resolve) => {
      const req = indexedDB.open(name);
      req.onerror = () => resolve('unreadable');
      req.onsuccess = () => {
        const idb = req.result;
        const stores = [LEGACY_DOCS_STORE, LEGACY_DELETED_DOCS_STORE].filter(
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
    parts.push(`${name}:${summary}`);
  }
  return parts.join('|') || 'none';
}

export async function legacyIntact(legacy: LegacyDatabase): Promise<boolean> {
  const current = await legacyFingerprint(legacy.mode);
  if (current === legacy.fingerprint) return true;
  if (legacy.mode !== 'plain' || current === 'none') return false;
  const databases = (fingerprint: string) =>
    fingerprint.split(/\|(?=rxdb-dexie-)/);
  const copied = new Set(databases(legacy.fingerprint));
  return databases(current).every((part) => copied.has(part));
}

export async function copyLegacy(
  credentials: DatabaseCredentials,
  state: Extract<StorageState, { phase: 'copying' }> | undefined,
  onProgress: OnProgress,
): Promise<AppDatabase> {
  const { mode } = credentials;
  const into: DatabaseId = { mode, slot: state?.slot ?? 0 };
  const attempts = state?.attempts ?? 0;
  if (attempts >= MAX_ATTEMPTS) throw new UpdateFailedError();
  await waitForNoOldTabs((tabs) =>
    onProgress(
      tabs > 0 ? { name: 'waiting-for-tabs', tabs } : { name: 'starting' },
    ),
  );
  onProgress({ name: 'starting' });
  const other: EncryptionMode = mode === 'plain' ? 'encrypted' : 'plain';
  if (state && !(await legacyHolds(mode)) && (await legacyHolds(other))) {
    await deleteDatabase(into);
    await updateStorageState({ type: 'COPY_SOURCE_CHANGED', mode: other });
    throw new ModeChangedError();
  }
  // Read the old records first so a wrong password fails before anything is changed or deleted.
  const legacy = await streamLegacy(credentials, databaseCollections as any);
  console.debug('storage: copying the records from before the update');
  // Identify the exact old file that was read so a later save by an old tab is noticed.
  const fingerprint = legacy.signature ?? (await legacyFingerprint(mode));
  await updateStorageState({ type: 'COPY_STARTED', mode });
  await deleteDatabase(into);
  const db = await openOrCreateDatabase(into.slot, credentials);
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
      // An open old tab is not a failed copy, so do not count this try toward the attempt limit.
      await updateStorageState({ type: 'COPY_POSTPONED' });
      throw e;
    }
    if (attempts + 1 >= MAX_ATTEMPTS) throw new UpdateFailedError(e);
    throw e;
  }
}

async function hasDocuments(db: AppDatabase) {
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
export async function retireLegacy(db: AppDatabase): Promise<void> {
  const state = await readStorageState();
  if (state?.phase !== 'ready' || !state.legacy) return;
  const { legacy } = state;
  if (damagedRecordCount(db) > 0 || !(await hasDocuments(db))) return;

  if (await oldTabsMayBeOpen()) return;
  if (!(await legacyIntact(legacy))) return;

  if (legacy.mode === 'plain') await deleteLegacyPlain();
  else await deleteLegacyLokiFile();
  await updateStorageState({ type: 'LEGACY_DELETED' });
}
