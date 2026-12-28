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

/** Resets the copy-attempt count; reload the page to run the copy again. */
export async function resetCopyAttempts(): Promise<void> {
  await navigator.locks.request(START_LOCK, async () => {
    if ((await readStorageState())?.phase === 'copying') {
      await updateStorageState({ type: 'COPY_RETRIED' });
    }
  });
}

/**
 * The downloaded JSON file is unencrypted even if the RxDB 13 records had a
 * password.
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
 * Recovery escape hatch when copying RxDB 13 records fails; reload the page to
 * open the empty database.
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
 * Permanently deletes all RxDB 13 databases, including any records that were
 * never copied.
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

export type RxDb13DatabaseStatus = {
  uncopiedMode?: EncryptionMode;
  unprotected: boolean;
};

/**
 * Checks for leftover RxDB 13 databases so the UI can warn about uncopied or
 * unencrypted records.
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
