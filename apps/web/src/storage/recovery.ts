// Some RxDB 13 records may not be copied, or may stay on the device after the
// update. This file lets the user try the copy again, download those records,
// start with no records, or delete the old databases.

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

/**
 * Lets an update retry copying RxDB 13 records after Mere gave up. Reload the
 * page afterwards to run the copy.
 */
export async function resetCopyAttempts(): Promise<void> {
  await navigator.locks.request(START_LOCK, async () => {
    if ((await readStorageState())?.phase === 'copying') {
      await updateStorageState({ type: 'COPY_RETRIED' });
    }
  });
}

/**
 * Downloads the RxDB 13 records as a backup file, so a user can keep or
 * import records that the update did not copy. The file is not password
 * protected, even if the records were, so tell the user.
 */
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
 * Lets a user whose RxDB 13 records cannot be copied use Mere anyway, for
 * example to import a backup. Reload the page afterwards to open the empty
 * database. The old records stay on the device, and nothing changes if Mere
 * already has a working database.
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
 * Lets a user delete old records that Mere kept because it could not tell
 * whether deleting them was safe. Ask the user first, because this also
 * deletes records that were never copied, and they cannot be recovered.
 */
export async function deleteRxDb13Databases(): Promise<void> {
  await deleteRxDb13Plain();
  await deleteRxDb13LokiFile();
  const state = await readStorageState();
  if (state && state.phase !== 'copying') {
    await updateStorageState({ type: 'RXDB13_DELETED' });
  }
}

/**
 * Checks for an unencrypted copy made by this version of Mere after the
 * user turned password protection on, so the app can warn that the password
 * does not protect it. RxDB 13 copies are checked by
 * `getRxDb13DatabaseStatus`.
 */
export async function hasUnprotectedCopy(db: AppDatabase): Promise<boolean> {
  return (
    isEncrypted(db) &&
    ((await databaseExists({ mode: 'plain', slot: 0 })) ||
      (await databaseExists({ mode: 'plain', slot: 1 })))
  );
}

/**
 * Tells the app what to warn the user about. `uncopiedMode` is set when old
 * records may be missing from the new database. `unprotected` means the user
 * has a password now, but unencrypted old records remain that anyone using
 * the device could read.
 */
export type RxDb13DatabaseStatus = {
  uncopiedMode?: EncryptionMode;
  unprotected: boolean;
};

/**
 * Checks for RxDB 13 records left on the device, so the app can warn the
 * user about records that were not copied or that the password does not
 * protect. Returns `undefined` if there are none, or if Mere has not saved
 * its storage state yet.
 */
export async function getRxDb13DatabaseStatus(): Promise<
  RxDb13DatabaseStatus | undefined
> {
  const state = await readStorageState();
  if (!state) {
    return undefined;
  }
  const copiedDatabase =
    state.phase === 'copying' ? undefined : state.rxDb13Database;
  const modesOnDevice: EncryptionMode[] = [];
  for (const mode of ['plain', 'encrypted'] as const) {
    if (await rxDb13HasRecords(mode)) {
      modesOnDevice.push(mode);
    }
  }
  if (!modesOnDevice.length) {
    return undefined;
  }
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
