import { useCallback, useRef, useState } from 'react';
import type { RxCollection } from 'rxdb';
import { usePauseSyncJobs } from '../../sync/SyncJobProvider';
import { useUpdateLocalConfig } from '../../../app/providers/LocalConfigProvider';
import { useRxDb } from '../../../app/providers/RxDbProvider';
import {
  copyInto,
  holds,
  type CopyBatch,
} from '../../../app/providers/storage/copyInto';
import {
  assertSelected,
  closeDatabase,
  commitDatabase,
  createOtherModeDatabase,
  damagedRecords,
  destroyDatabase,
  finishModeChange,
  flushDatabase,
  syncDatabase,
  type AppDatabase,
} from '../../../app/providers/storage/openDatabase';
import { legacyStatus } from '../../../app/providers/storage/recovery';
import type { Access } from '../../../app/providers/storage/storageState';
import { withExclusive } from '../../../app/providers/storage/tabLock';

const BATCH_SIZE = 500;

const UNSAFE = {
  damaged:
    'Some records in this database could not be read, and changing encryption would delete them for good. Sync your connections or import a backup first. Your records were not changed.',
  diverged:
    'Records from an older version of Mere are still on this device and are not part of the records you see now. Decide what to do with them under "Records from before the update" first. Your records were not changed.',
};

class UnsafeChange extends Error {
  constructor(reason: keyof typeof UNSAFE) {
    super(UNSAFE[reason]);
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
    const copyOf = target.collections[
      name as keyof typeof target.collections
    ] as unknown as RxCollection;
    const docs = await col.find().exec();
    const copies = await copyOf
      .findByIds(docs.map((doc) => doc.primary))
      .exec();
    for (const doc of docs) {
      const copy = copies.get(doc.primary);
      // Check both directions so fields dropped from source are not kept in target.
      const [theirs, ours] = [copy?.toMutableJSON(), doc.toMutableJSON()];
      if (!copy || !holds(theirs, ours) || !holds(ours, theirs)) {
        throw new Error(`${name} changed while encryption was being changed`);
      }
    }
    const count = await copyOf.count().exec();
    if (count !== docs.length) {
      throw new Error(
        `${name}: the copy holds ${count} of ${docs.length} records`,
      );
    }
  }
}

type MigrationState =
  | { status: 'idle' }
  | {
      status: 'processing';
      encrypting: boolean;
      step: 'checking' | 'copying' | 'source-closed' | 'switched';
    }
  | { status: 'failed'; error: string; needsReload: boolean }
  | { status: 'done' };

type MigrationAction =
  | { type: 'START'; encrypting: boolean }
  | { type: 'COPYING' }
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
  if (error instanceof UnsafeChange) return error.message;
  if ((error as Error)?.name === 'OtherTabsOpenError')
    return "Close other Mere tabs, then try again. Your records weren't changed.";
  return (
    `Couldn't ${encrypting ? 'turn on' : 'remove'} password protection. Your records weren't changed. ` +
    (needsReload ? 'Reload Mere before you try again.' : 'Please try again.')
  );
}

/**
 * Tracks how far an encryption change got, because that decides what a failure
 * needs (before source-closed: try again; source-closed: reload; switched:
 * reload to finish). Steps move only forward except SWITCH_UNDONE.
 */
export function encryptionMigrationReducer(
  state: MigrationState,
  action: MigrationAction,
): MigrationState {
  if (action.type === 'START') {
    if (!canStart(state)) return state;
    return {
      status: 'processing',
      encrypting: action.encrypting,
      step: 'checking',
    };
  }
  if (state.status !== 'processing') return state;

  switch (action.type) {
    case 'COPYING':
      return state.step === 'checking' ? { ...state, step: 'copying' } : state;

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
  const pauseSyncJobs = usePauseSyncJobs();
  const updateLocalConfig = useUpdateLocalConfig();
  // Holds the state between renders so a second call before React re-renders sees the current one.
  const latest = useRef<MigrationState>({ status: 'idle' });
  const [state, setState] = useState(latest.current);
  const dispatch = useCallback((action: MigrationAction) => {
    latest.current = encryptionMigrationReducer(latest.current, action);
    setState(latest.current);
  }, []);

  const migrate = useCallback(
    async (access: Access) => {
      if (!canStart(latest.current)) return;
      const encrypting = access.mode === 'encrypted';
      dispatch({ type: 'START', encrypting });
      let uncommitted: AppDatabase | undefined;
      let resumeSyncJobs: (() => void) | undefined;

      try {
        if (damagedRecords(db) > 0) throw new UnsafeChange('damaged');
        await withExclusive(async () => {
          resumeSyncJobs = await pauseSyncJobs();
          await assertSelected(db);
          if (encrypting && (await legacyStatus()).uncopiedMode) {
            throw new UnsafeChange('diverged');
          }
          // Pull writes another tab committed right before releasing the shared lock.
          await syncDatabase(db);
          // syncDatabase may have encountered newly unreadable rows.
          if (damagedRecords(db) > 0) throw new UnsafeChange('damaged');
          dispatch({ type: 'COPYING' });
          const target = await createOtherModeDatabase(access);
          uncommitted = target;
          await copyInto(target, allDocuments(db));
          await flushDatabase(target);
          // withExclusive only blocks other tabs; closeDatabase drains in-flight local writes and blocks new ones.
          let lateWrites = 0;
          const changes = db.$.subscribe(() => lateWrites++);
          await assertSameContent(db, target);
          dispatch({ type: 'SOURCE_CLOSED' });
          await closeDatabase(db);
          changes.unsubscribe();
          if (lateWrites > 0) {
            throw new Error(
              'records changed while encryption was being changed',
            );
          }
          await commitDatabase(target);
          dispatch({ type: 'SWITCHED' });
          uncommitted = undefined;
          // Sync stays paused through the reload: queued jobs still hold the source.
          resumeSyncJobs = undefined;
          updateLocalConfig({ use_encrypted_database: encrypting });
          await closeDatabase(target);
          await finishModeChange(access);
          if ((await legacyStatus()).unprotected) {
            throw new Error('the copy from before the update is still there');
          }
        });
        onSuccess();
        dispatch({ type: 'SUCCEEDED' });
        // The page has to reload now, so don't allow another migration.
        setTimeout(() => window.location.reload(), 0);
      } catch (error) {
        console.error(error);
        if ((error as Error)?.name === 'ModeChangeLostError') {
          dispatch({ type: 'SWITCH_UNDONE' });
          updateLocalConfig({ use_encrypted_database: !encrypting });
        }
        let cleanupFailed = false;
        if (uncommitted) {
          try {
            await destroyDatabase(uncommitted);
          } catch (e) {
            console.error(e);
            cleanupFailed = true;
          }
        }
        resumeSyncJobs?.();
        dispatch({ type: 'FAILED', error, cleanupFailed });
      }
    },
    [db, dispatch, onSuccess, pauseSyncJobs, updateLocalConfig],
  );

  return {
    migrate,
    isProcessing: state.status === 'processing',
    error: state.status === 'failed' ? state.error : '',
    needsReload: state.status === 'failed' && state.needsReload,
  };
}
