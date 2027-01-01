import {
  copyInto,
  splitIntoBatches,
  type CopyBatch,
} from '../../../storage/copyInto';
import {
  closeDatabase,
  damagedRecordCount,
  deleteOpenDatabase,
  syncDatabase,
  type AppDatabase,
} from '../../../storage/database';
import {
  assertIsCurrentDatabase,
  switchToDatabase,
  createOtherModeDatabase,
  finishSwitch,
  SwitchUndoneError,
} from '../../../storage/openDatabase';
import { getRxDb13Copies } from '../../../storage/recovery';
import type { DatabaseCredentials } from '../../../storage/storageState';
import {
  OtherTabsOpenError,
  withExclusiveTabLock,
} from '../../../storage/tabLock';

const UNSAFE_CHANGE_MESSAGES = {
  damaged:
    'Some records could not be read, and removing password protection would delete them permanently. Sync your connections or import a backup, then reload Mere before trying again. Your records were not changed.',
  uncopied:
    'Older records from before the update are still on this device and may include items or changes not shown here. You can only set a password once you delete them under "Records from before the update". You do not have to download a copy first, but doing so is safer. Your records were not changed.',
};

class UnsafeChangeError extends Error {
  constructor(reason: keyof typeof UNSAFE_CHANGE_MESSAGES) {
    super(UNSAFE_CHANGE_MESSAGES[reason]);
    this.name = 'UnsafeChangeError';
  }
}

async function* allDocuments(db: AppDatabase): AsyncGenerator<CopyBatch> {
  for (const [collection, col] of Object.entries(db.collections)) {
    const docs = (await col.find().exec()).map((doc) => doc.toMutableJSON());
    for (const batch of splitIntoBatches(docs)) {
      yield { collection, docs: batch };
    }
  }
}

async function assertSafeToCopy(db: AppDatabase, encrypting: boolean) {
  await assertIsCurrentDatabase(db);
  const oldCopies = await getRxDb13Copies();
  // Enabling encryption won't auto-delete uncopied plain RxDB 13 records.
  const hasUncopiedPlainRecords = oldCopies.some(
    (copy) => copy.mode === 'plain' && !copy.isCopied,
  );
  if (encrypting && hasUncopiedPlainRecords) {
    throw new UnsafeChangeError('uncopied');
  }
  await syncDatabase(db);
  assertNoDamagedRecords(db);
}

function assertNoDamagedRecords(db: AppDatabase) {
  if (damagedRecordCount(db) > 0) {
    throw new UnsafeChangeError('damaged');
  }
}

async function assertNoUnprotectedRxDb13Copy() {
  const oldCopies = await getRxDb13Copies();
  if (oldCopies.some((copy) => copy.isUnprotected)) {
    throw new Error('the copy from before the update is still there');
  }
}

async function tryToDelete(target: AppDatabase): Promise<boolean> {
  try {
    await deleteOpenDatabase(target);
    return true;
  } catch (e) {
    console.error(e);
    return false;
  }
}

type EncryptionChangeStep = 'copying' | 'source-closed' | 'switched';

export type EncryptionChangeResult =
  | { status: 'done' }
  | { status: 'failed'; error: string; needsReload: boolean };

function failedChange(
  encrypting: boolean,
  error: unknown,
  step: EncryptionChangeStep,
  cleanupFailed: boolean,
): EncryptionChangeResult {
  if (step === 'switched') {
    return {
      status: 'failed',
      error: encrypting
        ? 'Password protection is on, but an unprotected copy of your records may still be on this device. Reload Mere to finish.'
        : 'Password protection is off, but a protected copy of your records may still be on this device. Reload Mere to finish.',
      needsReload: true,
    };
  }
  const needsReload = step === 'source-closed' || cleanupFailed;
  return {
    status: 'failed',
    error: failureMessage(encrypting, error, needsReload),
    needsReload,
  };
}

function failureMessage(
  encrypting: boolean,
  error: unknown,
  needsReload: boolean,
) {
  if (error instanceof UnsafeChangeError) {
    return error.message;
  }
  if (error instanceof OtherTabsOpenError) {
    return "Close other Mere tabs, then try again. Your records weren't changed.";
  }
  return (
    `Couldn't ${encrypting ? 'turn on' : 'remove'} password protection. Your records weren't changed. ` +
    (needsReload ? 'Reload Mere before you try again.' : 'Please try again.')
  );
}

/**
 * Copies all records between plain and encrypted storage, switches to the new
 * database, and deletes the old one. Reload the page when the result has
 * `status` set to `'done'` or `needsReload` set to `true`.
 *
 * @param db Open app database whose records will be copied.
 * @param credentials Target encryption mode and password when encrypting.
 * @param runWithSyncPaused Runs the copy step while sync jobs are paused.
 * @returns Result indicating whether the switch succeeded or failed, with a
 *   user message and reload flag on failure.
 */
export async function changeEncryption(
  db: AppDatabase,
  credentials: DatabaseCredentials,
  runWithSyncPaused: <T>(operation: () => Promise<T>) => Promise<T>,
): Promise<EncryptionChangeResult> {
  const encrypting = credentials.mode === 'encrypted';
  let step: EncryptionChangeStep = 'copying';
  let targetToDeleteOnFailure: AppDatabase | undefined;
  let writeCount = 0;
  const writes = db.$.subscribe(() => writeCount++);

  try {
    assertNoDamagedRecords(db);
    await withExclusiveTabLock(async () => {
      // Keep db open until runWithSyncPaused returns so resumed sync can use it on failure.
      const target = await runWithSyncPaused(async () => {
        await assertSafeToCopy(db, encrypting);
        // Reset after sync. Local writes during the copy abort the switch.
        writeCount = 0;
        const target = await createOtherModeDatabase(credentials);
        targetToDeleteOnFailure = target;
        await copyInto(target, allDocuments(db));
        return target;
      });

      // Failures past here require a reload because db is closed.
      step = 'source-closed';
      await closeDatabase(db);
      if (writeCount > 0) {
        throw new Error('records changed while encryption was being changed');
      }

      await switchToDatabase(target);
      step = 'switched';
      targetToDeleteOnFailure = undefined;

      // Close target before finishSwitch reopens it (one RxDB instance per tab).
      await closeDatabase(target);
      await finishSwitch(credentials);
      await assertNoUnprotectedRxDb13Copy();
    });
    return { status: 'done' };
  } catch (error) {
    console.error(error);
    if (error instanceof SwitchUndoneError) {
      step = 'source-closed';
    }
    const cleanupFailed =
      targetToDeleteOnFailure !== undefined &&
      !(await tryToDelete(targetToDeleteOnFailure));
    return failedChange(encrypting, error, step, cleanupFailed);
  } finally {
    writes.unsubscribe();
  }
}
