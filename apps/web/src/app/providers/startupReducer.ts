import type { AppDatabase } from '../../storage/database';
import type { OpeningStep } from '../../storage/rxDb13/copyRxDb13Records';
import type { EncryptionMode } from '../../storage/storageState';

export type StartupState =
  | { status: 'checking-encryption' }
  | { status: 'locked'; error?: string }
  | { status: 'opening'; mode: EncryptionMode; step: OpeningStep }
  | { status: 'ready'; db: AppDatabase }
  | { status: 'failed'; message: string }
  | { status: 'needs-recovery'; mode: EncryptionMode };

export const openingState = (mode: EncryptionMode): StartupState => ({
  status: 'opening',
  mode,
  step: { name: 'starting' },
});

export type StartupAction =
  | { type: 'ENCRYPTION_CHECKED'; mode: EncryptionMode }
  | { type: 'CANNOT_START'; message: string }
  | { type: 'PASSWORD_EDITED' }
  | { type: 'PASSWORD_SUBMITTED' }
  | { type: 'PROGRESS'; step: OpeningStep }
  | { type: 'OPENED'; db: AppDatabase }
  | { type: 'OPEN_FAILED'; error: unknown };

/**
 * Tells the user why the database did not open and what to do next, which the
 * raw error does not say. Pass the encryption mode, because the message for
 * an unknown error depends on it.
 */
export function getOpenErrorMessage(
  err: unknown,
  mode: EncryptionMode,
): string {
  const text = `${(err as Error)?.name} ${(err as Error)?.message}`;
  switch ((err as Error)?.name) {
    case 'WrongPasswordError':
    case 'RxDb13PasswordError':
      return 'That password is not correct.';
    case 'DamagedDatabaseError':
      return 'Your password is correct, but the database is damaged and cannot be opened.';
    case 'UnknownStorageStateError':
      return 'This version of Mere does not recognize how your records are stored. Nothing was changed. Reload to get the latest version of Mere.';
    case 'OldTabChangedRecordsError':
      return 'Close other Mere tabs, then reload this page.';
    default:
      if (/quota/i.test(text)) {
        return 'Your device is out of storage for Mere. Free some space and try again. Nothing was changed.';
      }
      return mode === 'encrypted'
        ? 'There was an error decrypting your records with the provided password.'
        : 'There was an error initializing the database. Please try again.';
  }
}

/**
 * Chooses what the user sees while Mere starts: the password prompt, the
 * progress screen, an error, the recovery screen, or the app itself. Once the
 * app is open, it ignores any remaining startup action so the user is not sent
 * back to a loading or password screen.
 */
export function startupReducer(
  state: StartupState,
  action: StartupAction,
): StartupState {
  switch (action.type) {
    case 'ENCRYPTION_CHECKED':
      if (state.status !== 'checking-encryption') {
        return state;
      }
      return action.mode === 'encrypted'
        ? { status: 'locked' }
        : openingState('plain');

    case 'CANNOT_START':
      if (state.status === 'ready') {
        return state;
      }
      return { status: 'failed', message: action.message };

    case 'PASSWORD_EDITED':
      return state.status === 'locked' ? { status: 'locked' } : state;

    case 'PASSWORD_SUBMITTED':
      if (state.status !== 'locked') {
        return state;
      }
      return openingState('encrypted');

    case 'PROGRESS':
      if (state.status !== 'opening') {
        return state;
      }
      return { ...state, step: action.step };

    case 'OPENED':
      if (state.status !== 'opening') {
        return state;
      }
      return { status: 'ready', db: action.db };

    case 'OPEN_FAILED': {
      if (state.status !== 'opening') {
        return state;
      }
      if ((action.error as Error)?.name === 'UpdateFailedError') {
        return { status: 'needs-recovery', mode: state.mode };
      }
      const message = getOpenErrorMessage(action.error, state.mode);
      return state.mode === 'encrypted'
        ? { status: 'locked', error: message }
        : { status: 'failed', message };
    }
  }
}
