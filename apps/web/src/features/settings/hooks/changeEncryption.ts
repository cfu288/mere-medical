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
  // Turning encryption on will not auto-delete uncopied plain RxDB 13
  // records, leaving unencrypted data behind while the user expects a password.
  const hasUncopiedPlainRecords = oldCopies.some(
    (copy) => copy.mode === 'plain' && !copy.isCopied,
  );
  if (encrypting && hasUncopiedPlainRecords) {
    throw new UnsafeChangeError('uncopied');
  }
  // Pull in records another tab may have written before releasing its lock.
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
 * Switches the database between plain and encrypted storage.
 *
 * - On `{ status: 'done' }`, `db` is closed and storage has switched; reload the
 *   page to open the new database.
 * - On `{ status: 'failed', needsReload: false }`, `db` stays open without
 *   switching (resumed sync can still write to it); show `error` and allow
 *   retrying.
 * - On `{ status: 'failed', needsReload: true }`, `db` may be closed or storage
 *   may already have switched with the old copy still on disk; show `error` and
 *   reload the page before trying again.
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
    // Lock out other tabs so none write after the copy or open the
    // wrong database mid-switch.
    await withExclusiveTabLock(async () => {
      // Keep db open until runWithSyncPaused returns; on failure, resumed
      // sync jobs still use db.
      const target = await runWithSyncPaused(async () => {
        await assertSafeToCopy(db, encrypting);
        // Reset after syncing other tabs; any local write during the copy
        // may be missed and aborts the switch.
        writeCount = 0;
        const target = await createOtherModeDatabase(credentials);
        targetToDeleteOnFailure = target;
        await copyInto(target, allDocuments(db));
        return target;
      });

      // Any failure from here on needs a page reload because this tab's database is closed.
      step = 'source-closed';
      await closeDatabase(db);
      if (writeCount > 0) {
        throw new Error('records changed while encryption was being changed');
      }

      await switchToDatabase(target);
      step = 'switched';
      targetToDeleteOnFailure = undefined;

      // Close target first because finishSwitch reopens it and RxDB allows one instance per tab.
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
