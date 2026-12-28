import { useCallback, useRef, useState } from 'react';
import { useRunWithSyncPaused } from '../../sync/SyncJobProvider';
import { useRxDb } from '../../../app/providers/RxDbProvider';
import type { DatabaseCredentials } from '../../../storage/storageState';
import { changeEncryption } from './changeEncryption';
import {
  canStart,
  encryptionMigrationReducer,
  type MigrationAction,
  type MigrationState,
} from './encryptionMigrationReducer';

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

      const result = await changeEncryption(
        db,
        credentials,
        runWithSyncPaused,
        dispatch,
      );
      if (!result.succeeded) {
        const { error, cleanupFailed } = result;
        dispatch({ type: 'FAILED', error, cleanupFailed });
        return;
      }
      onSuccess();
      dispatch({ type: 'SUCCEEDED' });
      setTimeout(() => window.location.reload(), 0);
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
