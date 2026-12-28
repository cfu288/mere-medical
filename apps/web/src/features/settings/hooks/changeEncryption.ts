import type { RxCollection } from 'rxdb';
import {
  copyInto,
  containsEveryField,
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
} from '../../../storage/openDatabase';
import { getRxDb13DatabaseStatus } from '../../../storage/recovery';
import type { DatabaseCredentials } from '../../../storage/storageState';
import { withExclusiveTabLock } from '../../../storage/tabLock';

const BATCH_SIZE = 500;

const UNSAFE_CHANGE_MESSAGES = {
  damaged:
    'Some records in this database could not be read, and changing encryption would delete them for good. Sync your connections or import a backup first. Your records were not changed.',
  diverged:
    'Records from an older version of Mere are still on this device and are not part of the records you see now. Decide what to do with them under "Records from before the update" first. Your records were not changed.',
};

export class UnsafeChange extends Error {
  constructor(reason: keyof typeof UNSAFE_CHANGE_MESSAGES) {
    super(UNSAFE_CHANGE_MESSAGES[reason]);
  }
}

async function* allDocuments(db: AppDatabase): AsyncGenerator<CopyBatch> {
  for (const [collection, col] of Object.entries(db.collections)) {
    const docs = (await col.find().exec()).map((doc) => doc.toMutableJSON());
    for (let i = 0; i < docs.length; i += BATCH_SIZE) {
      yield { collection, docs: docs.slice(i, i + BATCH_SIZE) };
    }
  }
}

async function assertSameContent(source: AppDatabase, target: AppDatabase) {
  for (const [name, col] of Object.entries(source.collections)) {
    const targetCollection = target.collections[
      name as keyof typeof target.collections
    ] as unknown as RxCollection;
    const docs = await col.find().exec();
    const copies = await targetCollection
      .findByIds(docs.map((doc) => doc.primary))
      .exec();
    for (const doc of docs) {
      const copy = copies.get(doc.primary);
      const [targetDoc, sourceDoc] = [
        copy?.toMutableJSON(),
        doc.toMutableJSON(),
      ];
      if (
        !copy ||
        !containsEveryField(targetDoc, sourceDoc) ||
        !containsEveryField(sourceDoc, targetDoc)
      ) {
        throw new Error(`${name} changed while encryption was being changed`);
      }
    }
    const count = await targetCollection.count().exec();
    if (count !== docs.length) {
      throw new Error(
        `${name}: the copy holds ${count} of ${docs.length} records`,
      );
    }
  }
}

async function assertSafeToCopy(db: AppDatabase, encrypting: boolean) {
  await assertIsCurrentDatabase(db);
  if (encrypting && (await getRxDb13DatabaseStatus())?.uncopiedMode) {
    throw new UnsafeChange('diverged');
  }
  // Pull in records another tab may have written before releasing its lock.
  await syncDatabase(db);
  assertNoDamagedRecords(db);
}

function assertNoDamagedRecords(db: AppDatabase) {
  if (damagedRecordCount(db) > 0) {
    throw new UnsafeChange('damaged');
  }
}

function countWrites(db: AppDatabase) {
  const writes = { count: 0 };
  db.$.subscribe(() => writes.count++);
  return writes;
}

async function deletePreviousDatabase(credentials: DatabaseCredentials) {
  await finishSwitch(credentials);
  if ((await getRxDb13DatabaseStatus())?.unprotected) {
    throw new Error('the copy from before the update is still there');
  }
}

async function copyAllRecords(source: AppDatabase, copy: AppDatabase) {
  await copyInto(copy, allDocuments(source));
  const writesAfterCopy = countWrites(source);
  await assertSameContent(source, copy);
  return writesAfterCopy;
}

async function tryToDelete(copy: AppDatabase): Promise<boolean> {
  try {
    await deleteOpenDatabase(copy);
    return true;
  } catch (e) {
    console.error(e);
    return false;
  }
}

export type EncryptionChangeStep =
  | { type: 'SOURCE_CLOSED' }
  | { type: 'SWITCHED' }
  | { type: 'SWITCH_UNDONE' };

type EncryptionChangeResult =
  | { succeeded: true }
  | { succeeded: false; error: unknown; cleanupFailed: boolean };

/**
 * On success, `db` is closed and storage has switched, so the page must reload
 * to open the new database.
 *
 * On failure, `db` stays open and you can retry only if `onStep` never saw
 * `SOURCE_CLOSED` and `cleanupFailed` is false. Otherwise reload the page:
 * `db` may be closed, or storage may already have switched (when `SWITCHED`
 * was not followed by `SWITCH_UNDONE`) with the old copy still on disk.
 */
export async function changeEncryption(
  db: AppDatabase,
  credentials: DatabaseCredentials,
  runWithSyncPaused: <T>(operation: () => Promise<T>) => Promise<T>,
  onStep: (step: EncryptionChangeStep) => void,
): Promise<EncryptionChangeResult> {
  const encrypting = credentials.mode === 'encrypted';
  let copyToDeleteOnFailure: AppDatabase | undefined;

  try {
    assertNoDamagedRecords(db);
    // Lock out other tabs so none write after the copy or open the
    // wrong database mid-switch.
    await withExclusiveTabLock(async () => {
      // Keep db open until runWithSyncPaused returns; on failure, resumed
      // sync jobs still use db.
      const { copy, writesAfterCopy } = await runWithSyncPaused(async () => {
        await assertSafeToCopy(db, encrypting);
        const copy = await createOtherModeDatabase(credentials);
        copyToDeleteOnFailure = copy;
        return { copy, writesAfterCopy: await copyAllRecords(db, copy) };
      });

      // Mark closed before awaiting `closeDatabase` in case closing itself fails partway.
      onStep({ type: 'SOURCE_CLOSED' });
      await closeDatabase(db);
      if (writesAfterCopy.count > 0) {
        throw new Error('records changed while encryption was being changed');
      }

      await switchToDatabase(copy);
      onStep({ type: 'SWITCHED' });
      copyToDeleteOnFailure = undefined;

      // deletePreviousDatabase reopens copy; RxDB allows only one open
      // instance per tab.
      await closeDatabase(copy);
      await deletePreviousDatabase(credentials);
    });
    return { succeeded: true };
  } catch (error) {
    console.error(error);
    if ((error as Error)?.name === 'SwitchUndoneError') {
      onStep({ type: 'SWITCH_UNDONE' });
    }
    const cleanupFailed =
      copyToDeleteOnFailure !== undefined &&
      !(await tryToDelete(copyToDeleteOnFailure));
    return { succeeded: false, error, cleanupFailed };
  }
}
