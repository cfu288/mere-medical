import { exportRxDb13Backup } from './backup';
import { databaseCollections } from './collections';
import { deleteRxDb13LokiFile, deleteRxDb13Plain } from './rxDb13/names';
import {
  databaseExists,
  deleteDatabase,
  isEncrypted,
  type AppDatabase,
} from './database';
import {
  rxDb13HasRecords,
  rxDb13DatabaseUnchanged,
} from './rxDb13/copyRxDb13Records';
import { START_LOCK } from './openDatabase';
import {
  readStorageState,
  updateStorageState,
  type DatabaseCredentials,
  type EncryptionMode,
} from './storageState';
import { withExclusiveTabLock } from './tabLock';

const DOWNLOAD_URL_LIFETIME_MS = 60_000;

/** Resets the copy-attempt count; reload the page to run the copy again. */
export async function resetCopyAttempts(): Promise<void> {
  await navigator.locks.request(START_LOCK, async () => {
    if ((await readStorageState())?.phase === 'copying') {
      await updateStorageState({ type: 'COPY_RETRIED' });
    }
  });
}

/** Downloads pre-update RxDB 13 records as a JSON file with no password. */
export async function downloadRxDb13Records(
  credentials: DatabaseCredentials,
): Promise<void> {
  const blob = await exportRxDb13Backup(credentials, databaseCollections);
  const link = document.createElement('a');
  link.href = URL.createObjectURL(blob);
  link.download = `mere_records_before_update_${new Date().toISOString()}.json`;
  link.click();
  setTimeout(() => URL.revokeObjectURL(link.href), DOWNLOAD_URL_LIFETIME_MS);
}

/**
 * Deletes slot 0 in `mode` and marks startup ready while leaving RxDB 13
 * records intact; does nothing if a non-copying state is already saved.
 * Reload to open an empty database.
 */
export async function startEmpty(mode: EncryptionMode): Promise<void> {
  await withExclusiveTabLock(async () => {
    const state = await readStorageState();
    if (state && state.phase !== 'copying') {
      return;
    }
    await deleteDatabase({ mode, slot: 0 });
    await updateStorageState({ type: 'STARTED_EMPTY', mode });
  });
}

/**
 * Permanently deletes the RxDB 13 copy for `mode` without checking for open
 * old tabs or later changes; any copy in the other mode is kept.
 */
export async function deleteRxDb13Records(mode: EncryptionMode): Promise<void> {
  if (mode === 'plain') {
    await deleteRxDb13Plain();
  } else {
    await deleteRxDb13LokiFile();
  }
  const state = await readStorageState();
  if (
    state &&
    state.phase !== 'copying' &&
    state.rxDb13Database?.mode === mode
  ) {
    await updateStorageState({ type: 'RXDB13_DELETED' });
  }
}

/**
 * Used to warn the user when unencrypted RxDB 17 databases remain after
 * enabling a password.
 */
export async function hasUnprotectedCopy(db: AppDatabase): Promise<boolean> {
  return (
    isEncrypted(db) &&
    ((await databaseExists({ mode: 'plain', slot: 0 })) ||
      (await databaseExists({ mode: 'plain', slot: 1 })))
  );
}

/**
 * Remaining RxDB 13 copy on disk. Both `plain` and `encrypted` can exist when
 * an older version of Mere left the plain copy behind after enabling a password.
 * `isCopied` is true when this copy was copied into Mere and has not changed
 * since; `isUnprotected` is true when `mode` is `'plain'` while Mere uses
 * encryption.
 */
export type RxDb13Copy = {
  mode: EncryptionMode;
  isCopied: boolean;
  isUnprotected: boolean;
};

/**
 * Returns remaining RxDB 13 copies (plain, encrypted, or both), or `[]` before
 * initial startup saves storage state.
 */
export async function getRxDb13Copies(): Promise<RxDb13Copy[]> {
  const state = await readStorageState();
  if (!state) {
    return [];
  }
  const copiedDatabase =
    state.phase === 'copying' ? undefined : state.rxDb13Database;
  const copies: RxDb13Copy[] = [];
  for (const mode of ['encrypted', 'plain'] as const) {
    if (await rxDb13HasRecords(mode)) {
      const isCopied =
        copiedDatabase?.mode === mode &&
        (await rxDb13DatabaseUnchanged(copiedDatabase));
      const isUnprotected = mode === 'plain' && state.mode === 'encrypted';
      copies.push({ mode, isCopied, isUnprotected });
    }
  }
  return copies;
}
