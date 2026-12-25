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
  collectionCounts,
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
import { withExclusive } from '../../../app/providers/storage/tabLock';

const BATCH_SIZE = 500;

const UNSAFE = {
  damaged:
    'Some records in this database could not be read, and changing encryption would delete them for good. Sync your connections or import a backup first. Your records were not changed.',
  diverged:
    'The previous version of Mere changed the copy of your records from before the update. Decide what to do with it under "Records from before the update" first. Your records were not changed.',
  leftover:
    'An older copy of your records is still on this device, and a password would not protect it. Delete it under "Records from before the update" first. Your records were not changed.',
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
  | { status: 'processing' }
  | { status: 'failed'; error: string; needsReload: boolean };

export function useEncryptionMigration(onSuccess: () => void) {
  const db = useRxDb();
  const pauseSyncJobs = usePauseSyncJobs();
  const updateLocalConfig = useUpdateLocalConfig();
  const running = useRef(false);
  const [state, setState] = useState<MigrationState>({ status: 'idle' });
  const needsReload = state.status === 'failed' && state.needsReload;

  const migrate = useCallback(
    async (password?: string) => {
      if (running.current || needsReload) return;
      running.current = true;
      setState({ status: 'processing' });
      const encrypted = password !== undefined;
      let target: AppDatabase | undefined;
      let resumeSyncJobs: (() => void) | undefined;
      let committed = false;
      let sourceClosed = false;

      try {
        if (damagedRecords(db) > 0) throw new UnsafeChange('damaged');
        await withExclusive(async () => {
          resumeSyncJobs = await pauseSyncJobs();
          await assertSelected(db);
          if (encrypted) {
            const legacy = await legacyStatus();
            if (legacy.changed) throw new UnsafeChange('diverged');
            if (legacy.neverCopied) throw new UnsafeChange('leftover');
          }
          // Pull writes another tab committed right before releasing the shared lock.
          await syncDatabase(db);
          // syncDatabase may have encountered newly unreadable rows.
          if (damagedRecords(db) > 0) throw new UnsafeChange('damaged');
          target = await createOtherModeDatabase(password);
          await copyInto(target, allDocuments(db));
          await flushDatabase(target);
          // withExclusive only blocks other tabs; closeDatabase drains in-flight local writes and blocks new ones.
          let lateWrites = 0;
          const changes = db.$.subscribe(() => lateWrites++);
          await assertSameContent(db, target);
          sourceClosed = true;
          await closeDatabase(db);
          changes.unsubscribe();
          if (lateWrites > 0) {
            throw new Error(
              'records changed while encryption was being changed',
            );
          }
          await commitDatabase(target, await collectionCounts(target));
          committed = true;
          updateLocalConfig({ use_encrypted_database: encrypted });
          await closeDatabase(target);
          await finishModeChange(password);
          // Sync stays paused through the reload: queued jobs still hold the source.
        });
        onSuccess();
        setState({ status: 'idle' });
        // The page has to reload now, so don't allow another migration.
        setTimeout(() => window.location.reload(), 0);
      } catch (e) {
        console.error(e);
        if ((e as Error)?.name === 'ModeChangeLostError') {
          committed = false;
          target = undefined;
          updateLocalConfig({ use_encrypted_database: !encrypted });
        }
        if (committed) {
          setState({
            status: 'failed',
            error: encrypted
              ? 'Password protection is on, but an unprotected copy of your records may still be on this device. Reload Mere to finish.'
              : 'Password protection is off, but a protected copy of your records may still be on this device. Reload Mere to finish.',
            needsReload: true,
          });
          return;
        }
        let cleanupFailed = false;
        if (target) {
          try {
            await destroyDatabase(target);
          } catch (e) {
            console.error(e);
            cleanupFailed = true;
          }
        }
        resumeSyncJobs?.();
        const mustReload = cleanupFailed || sourceClosed;
        setState({
          status: 'failed',
          error:
            e instanceof UnsafeChange
              ? e.message
              : (e as Error)?.name === 'OtherTabsOpenError'
                ? "Close other Mere tabs, then try again. Your records weren't changed."
                : `Couldn't ${encrypted ? 'turn on' : 'remove'} password protection. Your records weren't changed. ` +
                  (mustReload
                    ? 'Reload Mere before you try again.'
                    : 'Please try again.'),
          needsReload: mustReload,
        });
        running.current = mustReload;
      }
    },
    [db, needsReload, onSuccess, pauseSyncJobs, updateLocalConfig],
  );

  return {
    migrate,
    isProcessing: state.status === 'processing',
    error: state.status === 'failed' ? state.error : '',
    needsReload,
  };
}
