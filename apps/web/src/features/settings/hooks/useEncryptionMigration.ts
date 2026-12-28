import { useCallback, useRef, useState } from 'react';
import { useRunWithSyncPaused } from '../../sync/SyncJobProvider';
import { useRxDb } from '../../../app/providers/RxDbProvider';
import type { DatabaseCredentials } from '../../../storage/storageState';
import {
  changeEncryption,
  type EncryptionChangeResult,
} from './changeEncryption';

type MigrationState =
  | { status: 'idle' }
  | { status: 'processing' }
  | EncryptionChangeResult;

const canStart = (state: MigrationState) =>
  state.status === 'idle' || (state.status === 'failed' && !state.needsReload);

export function useEncryptionMigration(onSuccess: () => void) {
  const db = useRxDb();
  const runWithSyncPaused = useRunWithSyncPaused();
  const stateRef = useRef<MigrationState>({ status: 'idle' });
  const [state, setState] = useState(stateRef.current);
  const updateState = useCallback((next: MigrationState) => {
    stateRef.current = next;
    setState(next);
  }, []);

  const migrate = useCallback(
    async (credentials: DatabaseCredentials) => {
      if (!canStart(stateRef.current)) {
        return;
      }
      updateState({ status: 'processing' });

      const result = await changeEncryption(db, credentials, runWithSyncPaused);
      if (result.status === 'done') {
        onSuccess();
        setTimeout(() => window.location.reload(), 0);
      }
      updateState(result);
    },
    [db, onSuccess, runWithSyncPaused, updateState],
  );

  return {
    migrate,
    isProcessing: state.status === 'processing',
    error: state.status === 'failed' ? state.error : '',
    needsReload: state.status === 'failed' && state.needsReload,
  };
}
