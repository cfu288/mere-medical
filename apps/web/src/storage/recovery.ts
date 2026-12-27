// Provides recovery helpers when copying RxDB 13 records fails or leaves old
// databases on the device. The recovery screen and Settings call them to retry
// the copy, download old records, start empty, or delete RxDB 13 databases.

import { exportRxDb13Backup } from './backup';
import { collectionSpecs } from './collections';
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

export async function resetCopyAttempts(): Promise<void> {
  await navigator.locks.request(START_LOCK, async () => {
    if ((await readStorageState())?.phase === 'copying')
      await updateStorageState({ type: 'COPY_RETRIED' });
  });
}

export async function downloadRxDb13Records(
  credentials: DatabaseCredentials,
): Promise<void> {
  const blob = await exportRxDb13Backup(credentials, collectionSpecs);
  const link = document.createElement('a');
  link.href = URL.createObjectURL(blob);
  link.download = `mere_records_before_update_${new Date().toISOString()}.json`;
  link.click();
  setTimeout(() => URL.revokeObjectURL(link.href), DOWNLOAD_URL_LIFETIME_MS);
}

/**
 * Deletes the new databases for `mode` and marks storage ready to start empty.
 * Mere leaves the RxDB 13 records on the device.
 */
export async function startEmpty(mode: EncryptionMode): Promise<void> {
  await withExclusiveTabLock(async () => {
    const state = await readStorageState();
    if (state && state.phase !== 'copying') return;
    await deleteDatabase({ mode, slot: 0 });
    await updateStorageState({ type: 'STARTED_EMPTY', mode });
  });
}

/**
 * Permanently deletes all RxDB 13 databases from the device. If copying is
 * finished, this also clears the saved `rxDb13Database` entry from state.
 */
export async function deleteRxDb13Databases(): Promise<void> {
  await deleteRxDb13Plain();
  await deleteRxDb13LokiFile();
  const state = await readStorageState();
  if (state && state.phase !== 'copying')
    await updateStorageState({ type: 'RXDB13_DELETED' });
}

/**
 * Returns true when password protection is on but an unencrypted database from
 * this version of Mere is still on the device because deleting it failed.
 */
export async function hasUnprotectedCopy(db: AppDatabase): Promise<boolean> {
  return (
    isEncrypted(db) &&
    ((await databaseExists({ mode: 'plain', slot: 0 })) ||
      (await databaseExists({ mode: 'plain', slot: 1 })))
  );
}

export type RxDb13DatabaseStatus = {
  uncopiedMode?: EncryptionMode;
  unprotected: boolean;
};

export async function getRxDb13DatabaseStatus(): Promise<
  RxDb13DatabaseStatus | undefined
> {
  const state = await readStorageState();
  if (!state) return undefined;
  const copiedDatabase =
    state.phase === 'copying' ? undefined : state.rxDb13Database;
  const modesOnDevice: EncryptionMode[] = [];
  for (const mode of ['plain', 'encrypted'] as const) {
    if (await rxDb13HasRecords(mode)) modesOnDevice.push(mode);
  }
  if (!modesOnDevice.length) return undefined;
  const unchangedMode =
    copiedDatabase &&
    modesOnDevice.includes(copiedDatabase.mode) &&
    (await rxDb13DatabaseUnchanged(copiedDatabase))
      ? copiedDatabase.mode
      : undefined;
  const uncopiedModes = modesOnDevice.filter((mode) => mode !== unchangedMode);
  return {
    uncopiedMode:
      uncopiedModes.find((mode) => mode === copiedDatabase?.mode) ??
      uncopiedModes[0],
    unprotected: state.mode === 'encrypted' && modesOnDevice.includes('plain'),
  };
}
