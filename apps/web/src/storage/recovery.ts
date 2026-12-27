// Gives people a way forward when copying records from the previous release
// fails or leaves old records behind. The recovery screen and Settings call
// these helpers to retry the copy, download old records, start empty, or
// delete the old records.

import { exportRxDb13Backup } from './backup';
import { databaseCollections } from './collections';
import { deleteRxDb13LokiFile, deleteRxDb13Plain } from './rxDb13/names';
import type { CollectionSpec } from './rxDb13/reader';
import { deleteDatabasesOf } from './database';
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

export function resetCopyAttempts(): Promise<void> {
  return navigator.locks.request(START_LOCK, async () => {
    if ((await readStorageState())?.phase === 'copying')
      await updateStorageState({ type: 'COPY_RETRIED' });
  }) as unknown as Promise<void>;
}

export async function downloadRxDb13Records(
  credentials: DatabaseCredentials,
): Promise<void> {
  const blob = await exportRxDb13Backup(
    credentials,
    databaseCollections as unknown as Record<string, CollectionSpec>,
  );
  const link = document.createElement('a');
  link.href = URL.createObjectURL(blob);
  link.download = `mere_records_before_update_${new Date().toISOString()}.json`;
  link.click();
  setTimeout(() => URL.revokeObjectURL(link.href), DOWNLOAD_URL_LIFETIME_MS);
}

/**
 * Deletes `mode`'s new databases and marks Mere ready to start empty; Mere
 * leaves the RxDB 13 records on the device.
 */
export async function startEmpty(mode: EncryptionMode): Promise<void> {
  await withExclusiveTabLock(async () => {
    const state = await readStorageState();
    if (state && state.phase !== 'copying') return;
    await deleteDatabasesOf(mode);
    await updateStorageState({ type: 'STARTED_EMPTY', mode });
  });
}

/**
 * Deletes the RxDB 13 databases permanently from the device and clears Mere's
 * saved legacy reference once copying is done.
 */
export async function deleteRxDb13Databases(): Promise<void> {
  await deleteRxDb13Plain();
  await deleteRxDb13LokiFile();
  const state = await readStorageState();
  if (state && state.phase !== 'copying')
    await updateStorageState({ type: 'RXDB13_DELETED' });
}

export type RxDb13DatabaseStatus = {
  exists: boolean;
  uncopiedMode?: EncryptionMode;
  unprotected: boolean;
};

export async function getRxDb13DatabaseStatus(): Promise<RxDb13DatabaseStatus> {
  const state = await readStorageState();
  if (!state) return { exists: false, unprotected: false };
  const copiedDatabase =
    state.phase === 'copying' ? undefined : state.rxDb13Database;
  const modesOnDevice: EncryptionMode[] = [];
  for (const mode of ['plain', 'encrypted'] as const) {
    if (await rxDb13HasRecords(mode)) modesOnDevice.push(mode);
  }
  const unchangedMode =
    copiedDatabase &&
    modesOnDevice.includes(copiedDatabase.mode) &&
    (await rxDb13DatabaseUnchanged(copiedDatabase))
      ? copiedDatabase.mode
      : undefined;
  const uncopiedModes = modesOnDevice.filter((mode) => mode !== unchangedMode);
  return {
    exists: modesOnDevice.length > 0,
    uncopiedMode:
      uncopiedModes.find((mode) => mode === copiedDatabase?.mode) ??
      uncopiedModes[0],
    unprotected: state.mode === 'encrypted' && modesOnDevice.includes('plain'),
  };
}
