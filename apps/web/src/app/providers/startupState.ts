import type { AppDatabase } from '../../storage/database';
import { SwitchUndoneError } from '../../storage/openDatabase';
import { OldTabChangedRecordsError } from '../../storage/oldTabs';
import {
  DamagedDatabaseError,
  WrongPasswordError,
} from '../../storage/rowStore';
import {
  UpdateFailedError,
  type OpeningStep,
} from '../../storage/rxDb13/copyRxDb13Records';
import { RxDb13PasswordError } from '../../storage/rxDb13/reader';
import {
  UnknownStorageStateError,
  type EncryptionMode,
} from '../../storage/storageState';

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

export const isOutOfStorage = (error: unknown) =>
  error instanceof Error && /quota/i.test(`${error.name} ${error.message}`);

export function getOpenErrorMessage(error: unknown): string {
  if (error instanceof SwitchUndoneError) {
    return 'Your password change or backup import could not be finished. Even if a message said it succeeded, the new copy would not open or was missing records, so Mere went back to your records from before that change. Reload Mere, then try the change again.';
  }
  if (
    error instanceof WrongPasswordError ||
    error instanceof RxDb13PasswordError
  ) {
    return 'That password is not correct.';
  }
  if (error instanceof DamagedDatabaseError) {
    return 'Your password is correct, but your saved records are damaged and cannot be opened on this device. If you have a backup, you can import it on another device.';
  }
  if (error instanceof UnknownStorageStateError) {
    return 'This version of Mere does not recognize how your records are stored. Nothing was changed. Reload to get the latest version of Mere.';
  }
  if (error instanceof OldTabChangedRecordsError) {
    return 'Close other Mere tabs, then reload this page.';
  }
  if (isOutOfStorage(error)) {
    return 'Your device is out of storage for Mere. Free some space and try again. Nothing was changed.';
  }
  return 'Mere could not open your records. Please try again.';
}

export function openFailedState(
  error: unknown,
  mode: EncryptionMode,
): StartupState {
  if (error instanceof UpdateFailedError) {
    return { status: 'needs-recovery', mode };
  }
  const message = getOpenErrorMessage(error);
  // Show the failure screen instead of the password screen: the restored database may use the other mode, so the page must reload to choose again.
  if (error instanceof SwitchUndoneError) {
    return { status: 'failed', message };
  }
  return mode === 'encrypted'
    ? { status: 'locked', error: message }
    : { status: 'failed', message };
}
