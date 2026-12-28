import { useCallback, useRef, useState } from 'react';
import type { RxCollection } from 'rxdb';
import { useRunWithSyncPaused } from '../../sync/SyncJobProvider';
import { useRxDb } from '../../../app/providers/RxDbProvider';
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

class UnsafeChange extends Error {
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

/** Verifies the switch and deletes the old database now instead of waiting for reload. */
async function deletePreviousDatabase(credentials: DatabaseCredentials) {
  await finishSwitch(credentials);
  if ((await getRxDb13DatabaseStatus())?.unprotected) {
    throw new Error('the copy from before the update is still there');
  }
}

type MigrationState =
  | { status: 'idle' }
  | {
      status: 'processing';
      encrypting: boolean;
      step: 'copying' | 'source-closed' | 'switched';
    }
  | { status: 'failed'; error: string; needsReload: boolean }
  | { status: 'done' };

type MigrationAction =
  | { type: 'START'; encrypting: boolean }
  | { type: 'SOURCE_CLOSED' }
  | { type: 'SWITCHED' }
  | { type: 'SWITCH_UNDONE' }
  | { type: 'SUCCEEDED' }
  | { type: 'FAILED'; error: unknown; cleanupFailed: boolean };

const canStart = (state: MigrationState) =>
  state.status === 'idle' || (state.status === 'failed' && !state.needsReload);

function failureMessage(
  encrypting: boolean,
  error: unknown,
  needsReload: boolean,
) {
  if (error instanceof UnsafeChange) {
    return error.message;
  }
  if ((error as Error)?.name === 'OtherTabsOpenError') {
    return "Close other Mere tabs, then try again. Your records weren't changed.";
  }
  return (
    `Couldn't ${encrypting ? 'turn on' : 'remove'} password protection. Your records weren't changed. ` +
    (needsReload ? 'Reload Mere before you try again.' : 'Please try again.')
  );
}

export function encryptionMigrationReducer(
  state: MigrationState,
  action: MigrationAction,
): MigrationState {
  if (action.type === 'START') {
    if (!canStart(state)) {
      return state;
    }
    return {
      status: 'processing',
      encrypting: action.encrypting,
      step: 'copying',
    };
  }
  if (state.status !== 'processing') {
    return state;
  }

  switch (action.type) {
    case 'SOURCE_CLOSED':
      return state.step === 'copying'
        ? { ...state, step: 'source-closed' }
        : state;

    case 'SWITCHED':
      return state.step === 'source-closed'
        ? { ...state, step: 'switched' }
        : state;

    case 'SWITCH_UNDONE':
      return state.step === 'switched'
        ? { ...state, step: 'source-closed' }
        : state;

    case 'SUCCEEDED':
      return state.step === 'switched' ? { status: 'done' } : state;

    case 'FAILED': {
      if (state.step === 'switched') {
        return {
          status: 'failed',
          error: state.encrypting
            ? 'Password protection is on, but an unprotected copy of your records may still be on this device. Reload Mere to finish.'
            : 'Password protection is off, but a protected copy of your records may still be on this device. Reload Mere to finish.',
          needsReload: true,
        };
      }
      const needsReload =
        state.step === 'source-closed' || action.cleanupFailed;
      return {
        status: 'failed',
        error: failureMessage(state.encrypting, action.error, needsReload),
        needsReload,
      };
    }
  }
}

export function useEncryptionMigration(onSuccess: () => void) {
  const db = useRxDb();
  const runWithSyncPaused = useRunWithSyncPaused();
  const stateRef = useRef<MigrationState>({ status: 'idle' });
  const [state, setState] = useState(stateRef.current);
  const dispatch = useCallback((action: MigrationAction) => {
    stateRef.current = encryptionMigrationReducer(stateRef.current, action);
    setState(stateRef.current);
  }, []);

  const migrate = useCallback(
    async (credentials: DatabaseCredentials) => {
      if (!canStart(stateRef.current)) {
        return;
      }
      const encrypting = credentials.mode === 'encrypted';
      dispatch({ type: 'START', encrypting });
      let copyToDeleteOnFailure: AppDatabase | undefined;

      try {
        assertNoDamagedRecords(db);
        // Plain and encrypted modes use separate IndexedDB stores. Toggling a password
        // copies every record to a new database, and the tab lock keeps other tabs from
        // writing after the copy or opening the wrong database mid-switch.
        await withExclusiveTabLock(async () => {
          // runWithSyncPaused only resumes sync if this throws, leaving it paused until
          // reload on success. Keep db open until it returns.
          const { copy, writesAfterCopy } = await runWithSyncPaused(
            async () => {
              await assertSafeToCopy(db, encrypting);
              const copy = await createOtherModeDatabase(credentials);
              copyToDeleteOnFailure = copy;
              await copyInto(copy, allDocuments(db));
              // Watch for writes that land between copyInto finishing and db closing.
              const writesAfterCopy = countWrites(db);
              await assertSameContent(db, copy);
              return { copy, writesAfterCopy };
            },
          );

          // Mark closed before awaiting `closeDatabase` in case closing itself fails partway.
          dispatch({ type: 'SOURCE_CLOSED' });
          await closeDatabase(db);
          if (writesAfterCopy.count > 0) {
            throw new Error(
              'records changed while encryption was being changed',
            );
          }

          await switchToDatabase(copy);
          dispatch({ type: 'SWITCHED' });
          copyToDeleteOnFailure = undefined;

          // RxDB cannot open the same database twice, and `deletePreviousDatabase` reopens it.
          await closeDatabase(copy);
          await deletePreviousDatabase(credentials);
        });
        onSuccess();
        dispatch({ type: 'SUCCEEDED' });
        setTimeout(() => window.location.reload(), 0);
      } catch (error) {
        console.error(error);
        if ((error as Error)?.name === 'SwitchUndoneError') {
          dispatch({ type: 'SWITCH_UNDONE' });
        }
        let cleanupFailed = false;
        if (copyToDeleteOnFailure) {
          try {
            await deleteOpenDatabase(copyToDeleteOnFailure);
          } catch (e) {
            console.error(e);
            cleanupFailed = true;
          }
        }
        dispatch({ type: 'FAILED', error, cleanupFailed });
      }
    },
    [db, dispatch, onSuccess, runWithSyncPaused],
  );

  return {
    migrate,
    isProcessing: state.status === 'processing',
    error: state.status === 'failed' ? state.error : '',
    needsReload: state.status === 'failed' && state.needsReload,
  };
}
