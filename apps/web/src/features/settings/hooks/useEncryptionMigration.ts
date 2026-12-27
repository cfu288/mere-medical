import { useCallback, useRef, useState } from 'react';
import type { RxCollection } from 'rxdb';
import { usePauseSyncJobs } from '../../sync/SyncJobProvider';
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
  flushDatabase,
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
      // Compare both ways, because the copy must have neither missing nor extra fields.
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
  // Holds the state between renders so a second call before React re-renders sees the current one.
  const stateRef = useRef<MigrationState>({ status: 'idle' });
  const [state, setState] = useState(stateRef.current);
  const dispatch = useCallback((action: MigrationAction) => {
    stateRef.current = encryptionMigrationReducer(stateRef.current, action);
    setState(stateRef.current);
  }, []);

  const migrate = useCallback(
    async (credentials: DatabaseCredentials) => {
      if (!canStart(stateRef.current)) return;
      const encrypting = credentials.mode === 'encrypted';
      dispatch({ type: 'START', encrypting });
      let unswitchedTarget: AppDatabase | undefined;
      let resumeSyncJobs: (() => void) | undefined;

      try {
        if (damagedRecordCount(db) > 0) throw new UnsafeChange('damaged');
        await withExclusiveTabLock(async () => {
          resumeSyncJobs = await pauseSyncJobs();
          await assertIsCurrentDatabase(db);
          if (encrypting && (await getRxDb13DatabaseStatus()).uncopiedMode) {
            throw new UnsafeChange('diverged');
          }
          // Pull writes another tab committed right before releasing the shared lock.
          await syncDatabase(db);
          // syncDatabase may have encountered newly unreadable rows.
          if (damagedRecordCount(db) > 0) throw new UnsafeChange('damaged');
          dispatch({ type: 'COPYING' });
          const target = await createOtherModeDatabase(credentials);
          unswitchedTarget = target;
          await copyInto(target, allDocuments(db));
          await flushDatabase(target);
          // withExclusiveTabLock only blocks other tabs; closeDatabase drains in-flight local writes and blocks new ones.
          let lateWrites = 0;
          const writeSubscription = db.$.subscribe(() => lateWrites++);
          await assertSameContent(db, target);
          dispatch({ type: 'SOURCE_CLOSED' });
          await closeDatabase(db);
          writeSubscription.unsubscribe();
          if (lateWrites > 0) {
            throw new Error(
              'records changed while encryption was being changed',
            );
          }
          await switchToDatabase(target);
          dispatch({ type: 'SWITCHED' });
          unswitchedTarget = undefined;
          // Sync stays paused through the reload: queued jobs still hold the source.
          resumeSyncJobs = undefined;
          await closeDatabase(target);
          await finishSwitch(credentials);
          if ((await getRxDb13DatabaseStatus()).unprotected) {
            throw new Error('the copy from before the update is still there');
          }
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
        if (unswitchedTarget) {
          try {
            await deleteOpenDatabase(unswitchedTarget);
          } catch (e) {
            console.error(e);
            cleanupFailed = true;
          }
        }
        resumeSyncJobs?.();
        dispatch({ type: 'FAILED', error, cleanupFailed });
      }
    },
    [db, dispatch, onSuccess, pauseSyncJobs],
  );

  return {
    migrate,
    isProcessing: state.status === 'processing',
    error: state.status === 'failed' ? state.error : '',
    needsReload: state.status === 'failed' && state.needsReload,
  };
}
