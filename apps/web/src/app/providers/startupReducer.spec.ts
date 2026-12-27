import {
  openingState,
  startupReducer,
  type StartupAction,
  type StartupState,
} from './startupReducer';
import type { AppDatabase } from '../../storage/database';
import { OldTabChangedRecordsError } from '../../storage/oldTabs';
import {
  DamagedDatabaseError,
  WrongPasswordError,
} from '../../storage/rowStore';
import { UpdateFailedError } from '../../storage/rxDb13/copyRxDb13Records';
import { RxDb13PasswordError } from '../../storage/rxDb13/reader';

const db = {} as AppDatabase;
const starting: StartupState = {
  status: 'opening',
  mode: 'encrypted',
  step: { name: 'starting' },
};
const failed = (error: Error): StartupAction => ({
  type: 'OPEN_FAILED',
  error,
});

describe('startup state', () => {
  it('if opening restarts after a failed copy, then the startup state resets to the starting step', () => {
    let state: StartupState = {
      status: 'opening',
      mode: 'encrypted',
      step: { name: 'copying', copied: 500 },
    };

    state = startupReducer(state, failed(new Error('QuotaExceededError')));
    state = startupReducer(state, { type: 'PASSWORD_SUBMITTED' });

    expect(state).toEqual(starting);
  });

  it('if copying the RxDB 13 records fails, then the recovery screen is shown', () => {
    expect(
      startupReducer(openingState('plain'), failed(new UpdateFailedError())),
    ).toEqual({ status: 'needs-recovery', mode: 'plain' });
  });

  it.each([
    [new WrongPasswordError(), 'That password is not correct.'],
    [new RxDb13PasswordError(), 'That password is not correct.'],
    [
      new DamagedDatabaseError(1),
      'Your password is correct, but the database is damaged and cannot be opened.',
    ],
    [
      new OldTabChangedRecordsError(),
      'Close other Mere tabs, then reload this page.',
    ],
    [
      new Error('QuotaExceededError'),
      'Your device is out of storage for Mere. Free some space and try again. Nothing was changed.',
    ],
    [
      new Error('unexpected'),
      'There was an error decrypting your records with the provided password.',
    ],
  ])(
    'if opening an encrypted database fails with %s, then the password screen shows the reason',
    (error, message) => {
      expect(startupReducer(openingState('encrypted'), failed(error))).toEqual({
        status: 'locked',
        error: message,
      });
    },
  );

  it('if opening an unencrypted database fails, then the failure screen is shown', () => {
    expect(
      startupReducer(openingState('plain'), failed(new Error('unexpected'))),
    ).toEqual({
      status: 'failed',
      message:
        'There was an error initializing the database. Please try again.',
    });
  });

  it('when a user edits the password, then the password error is cleared', () => {
    const edited: StartupAction = { type: 'PASSWORD_EDITED' };

    expect(
      startupReducer({ status: 'locked', error: 'wrong' }, edited),
    ).toEqual({ status: 'locked' });
  });

  it.each<StartupAction>([
    { type: 'ENCRYPTION_CHECKED', mode: 'encrypted' },
    { type: 'CANNOT_START', message: 'late' },
    { type: 'PASSWORD_EDITED' },
    { type: 'PASSWORD_SUBMITTED' },
    { type: 'PROGRESS', step: { name: 'starting' } },
    failed(new WrongPasswordError()),
  ])(
    'if $type arrives after the app is ready, then the ready startup state is kept unchanged',
    (action) => {
      const ready: StartupState = { status: 'ready', db };

      expect(startupReducer(ready, action)).toBe(ready);
    },
  );
});
