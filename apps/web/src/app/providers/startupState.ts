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

export function openFailedState(
  error: unknown,
  mode: EncryptionMode,
): StartupState {
  if ((error as Error)?.name === 'UpdateFailedError') {
    return { status: 'needs-recovery', mode };
  }
  const message = getOpenErrorMessage(error, mode);
  return mode === 'encrypted'
    ? { status: 'locked', error: message }
    : { status: 'failed', message };
}
