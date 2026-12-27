// Gives people a way forward when copying records from the previous release
// fails or leaves old records behind. The recovery screen and Settings call
// these helpers to retry the copy, download old records, start empty, or
// delete the old records.

import { exportLegacyBackup } from './backup';
import { databaseCollections } from './collections';
import { deleteLegacyLokiFile, deleteLegacyPlain } from './legacy/names';
import type { CollectionSpec } from './legacy/reader';
import { deleteDatabasesOf } from './database';
import { legacyHolds, legacyIntact } from './legacy/copyLegacy';
import { START_LOCK } from './openDatabase';
import {
  readStorageState,
  updateStorageState,
  type DatabaseCredentials,
  type EncryptionMode,
} from './storageState';
import { withExclusiveTabLock } from './tabLock';

const DOWNLOAD_URL_LIFETIME_MS = 60_000;

export function retryUpdate(): Promise<void> {
  return navigator.locks.request(START_LOCK, async () => {
    if ((await readStorageState())?.phase === 'copying')
      await updateStorageState({ type: 'COPY_RETRIED' });
  }) as unknown as Promise<void>;
}

export async function downloadLegacy(
  credentials: DatabaseCredentials,
): Promise<void> {
  const blob = await exportLegacyBackup(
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
export async function startFresh(mode: EncryptionMode): Promise<void> {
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
export async function deleteLegacy(): Promise<void> {
  await deleteLegacyPlain();
  await deleteLegacyLokiFile();
  const state = await readStorageState();
  if (state && state.phase !== 'copying')
    await updateStorageState({ type: 'LEGACY_DELETED' });
}

export type RxDb13DatabaseStatus = {
  exists: boolean;
  uncopiedMode?: EncryptionMode;
  unprotected: boolean;
};

export async function getRxDb13DatabaseStatus(): Promise<RxDb13DatabaseStatus> {
  const state = await readStorageState();
  const legacy = state?.phase === 'copying' ? undefined : state?.legacy;
  const held: EncryptionMode[] = [];
  for (const mode of ['plain', 'encrypted'] as const) {
    if (state && (await legacyHolds(mode))) held.push(mode);
  }
  const copied =
    legacy && held.includes(legacy.mode) && (await legacyIntact(legacy))
      ? legacy.mode
      : undefined;
  const uncopied = held.filter((mode) => mode !== copied);
  return {
    exists: held.length > 0,
    uncopiedMode: uncopied.find((mode) => mode === legacy?.mode) ?? uncopied[0],
    unprotected: state?.mode === 'encrypted' && held.includes('plain'),
  };
}
