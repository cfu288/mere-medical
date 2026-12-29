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

/** Downloads pre-update RxDB 13 records as a JSON file with no password. */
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

/** Gives up on copying RxDB 13 records; reload to open an empty database. */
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

export type RxDb13DatabaseStatus = {
  mode: EncryptionMode;
  isCopied: boolean;
  unprotected: boolean;
};

/**
 * Reports leftover RxDB 13 records on disk, or `undefined` when storage is
 * uninitialized or none exist.
 *
 * When both plain and encrypted copies exist, `mode` picks an uncopied or
 * modified one (preferring the copied or current mode as likely newest),
 * `isCopied` is `true` only when no uncopied or modified copy remains, and
 * `unprotected` is `true` whenever a plain copy remains while encrypted.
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
  const likelyNewestMode = copiedDatabase?.mode ?? state.mode;
  const uncopiedMode = uncopiedModes.includes(likelyNewestMode)
    ? likelyNewestMode
    : uncopiedModes[0];
  return {
    mode: uncopiedMode ?? modesOnDevice[0],
    isCopied: uncopiedMode === undefined,
    unprotected: state.mode === 'encrypted' && modesOnDevice.includes('plain'),
  };
}
