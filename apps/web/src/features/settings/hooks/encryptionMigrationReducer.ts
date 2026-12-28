import { UnsafeChange, type EncryptionChangeStep } from './changeEncryption';

export type MigrationState =
  | { status: 'idle' }
  | {
      status: 'processing';
      encrypting: boolean;
      step: 'copying' | 'source-closed' | 'switched';
    }
  | { status: 'failed'; error: string; needsReload: boolean }
  | { status: 'done' };

export type MigrationAction =
  | { type: 'START'; encrypting: boolean }
  | EncryptionChangeStep
  | { type: 'SUCCEEDED' }
  | { type: 'FAILED'; error: unknown; cleanupFailed: boolean };

export const canStart = (state: MigrationState) =>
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
