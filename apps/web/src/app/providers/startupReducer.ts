import type { AppDatabase } from '../../storage/database';
import type { OpeningStep } from '../../storage/legacy/copyLegacy';
import type { Mode } from '../../storage/storageState';

export type StartupState =
  | { status: 'finding-mode' }
  | { status: 'locked'; error?: string }
  | { status: 'opening'; step: OpeningStep }
  | { status: 'ready'; db: AppDatabase }
  | { status: 'failed'; message: string }
  | { status: 'needs-recovery' };

export type StartupAction =
  | { type: 'MODE_FOUND'; mode: Mode }
  | { type: 'CANNOT_START'; message: string }
  | { type: 'PASSWORD_EDITED' }
  | { type: 'OPEN' }
  | { type: 'PROGRESS'; step: OpeningStep }
  | { type: 'OPENED'; db: AppDatabase }
  | { type: 'OPEN_FAILED'; mode: Mode; error: unknown };

export function openErrorMessage(err: unknown, mode: Mode): string {
  const text = `${(err as Error)?.name} ${(err as Error)?.message}`;
  switch ((err as Error)?.name) {
    case 'WrongPasswordError':
    case 'LegacyPasswordError':
      return 'That password is not correct.';
    case 'DamagedDatabaseError':
      return 'Your password is correct, but the database is damaged and cannot be opened.';
    case 'UnknownStorageStateError':
      return 'This version of Mere does not recognize how your records are stored. Nothing was changed. Reload to get the latest version of Mere.';
    case 'OldTabsOpenError':
    case 'OtherTabsOpenError':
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
 * Tracks what the unlock/startup screen shows while the database opens. Each
 * action only works from the states listed here and does nothing from any other
 * state.
 *
 * - MODE_FOUND: finding-mode -> locked | opening
 * - CANNOT_START: any state except ready -> failed
 * - PASSWORD_EDITED: stays locked
 * - OPEN: finding-mode | locked | needs-recovery -> opening
 * - PROGRESS: stays opening
 * - OPENED: opening -> ready
 * - OPEN_FAILED: opening -> needs-recovery | locked | failed
 */
export function startupReducer(
  state: StartupState,
  action: StartupAction,
): StartupState {
  switch (action.type) {
    case 'MODE_FOUND':
      if (state.status !== 'finding-mode') return state;
      return action.mode === 'encrypted'
        ? { status: 'locked' }
        : { status: 'opening', step: { name: 'starting' } };

    case 'CANNOT_START':
      if (state.status === 'ready') return state;
      return { status: 'failed', message: action.message };

    case 'PASSWORD_EDITED':
      return state.status === 'locked' ? { status: 'locked' } : state;

    case 'OPEN':
      if (
        state.status !== 'finding-mode' &&
        state.status !== 'locked' &&
        state.status !== 'needs-recovery'
      )
        return state;
      return { status: 'opening', step: { name: 'starting' } };

    case 'PROGRESS':
      if (state.status !== 'opening') return state;
      return { status: 'opening', step: action.step };

    case 'OPENED':
      if (state.status !== 'opening') return state;
      return { status: 'ready', db: action.db };

    case 'OPEN_FAILED': {
      if (state.status !== 'opening') return state;
      if ((action.error as Error)?.name === 'UpdateFailedError')
        return { status: 'needs-recovery' };
      const message = openErrorMessage(action.error, action.mode);
      return action.mode === 'encrypted'
        ? { status: 'locked', error: message }
        : { status: 'failed', message };
    }
  }
}
