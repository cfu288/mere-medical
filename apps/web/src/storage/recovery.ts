import { exportRxDb13Backup } from './backup';
import { databaseCollections } from './collections';
import { deleteRxDb13Database } from './rxDb13/rxDb13Databases';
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

export async function resetCopyAttempts(): Promise<void> {
  await navigator.locks.request(START_LOCK, async () => {
    if ((await readStorageState())?.phase === 'copying') {
      await updateStorageState({ type: 'COPY_RETRIED' });
    }
  });
}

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
 * Permanently deletes the RxDB 13 records for `mode` without checking for open
 * old tabs or uncopied records. It also clears the tracked RxDB 13 entry from
 * storage state when `mode` matches it and storage is not copying.
 *
 * @param mode Which RxDB 13 copy to delete, leaving any copy in the other mode
 * intact.
 */
export async function deleteRxDb13Records(mode: EncryptionMode): Promise<void> {
  await deleteRxDb13Database(mode);
  const state = await readStorageState();
  if (
    state &&
    state.phase !== 'copying' &&
    state.rxDb13Database?.mode === mode
  ) {
    await updateStorageState({ type: 'RXDB13_DELETED' });
  }
}

export async function hasPlainDatabaseLeft(db: AppDatabase): Promise<boolean> {
  return (
    isEncrypted(db) &&
    ((await databaseExists({ mode: 'plain', slot: 0 })) ||
      (await databaseExists({ mode: 'plain', slot: 1 })))
  );
}

export type RxDb13Copy = {
  mode: EncryptionMode;
  isCopied: boolean;
  isUnprotected: boolean;
};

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
