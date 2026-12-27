import {
  openingState,
  startupReducer,
  type StartupAction,
  type StartupState,
} from './startupReducer';
import type { AppDatabase } from '../../storage/database';

const db = {} as AppDatabase;
const starting: StartupState = {
  status: 'opening',
  mode: 'encrypted',
  step: { name: 'starting' },
};
const failed = (name: string): StartupAction => ({
  type: 'OPEN_FAILED',
  error: Object.assign(new Error(), { name }),
});

describe('startup state', () => {
  it('if opening restarts after a failed copy, then the startup state resets to the starting step', () => {
    let state: StartupState = {
      status: 'opening',
      mode: 'encrypted',
      step: { name: 'copying', copied: 500 },
    };

    state = startupReducer(state, failed('QuotaExceededError'));
    state = startupReducer(state, { type: 'PASSWORD_SUBMITTED' });

    expect(state).toEqual(starting);
  });

  it('when copying progress arrives while waiting for tabs, then the startup state switches to copying', () => {
    const waiting: StartupState = {
      status: 'opening',
      mode: 'encrypted',
      step: { name: 'waiting-for-tabs', tabs: 2 },
    };

    expect(
      startupReducer(waiting, {
        type: 'PROGRESS',
        step: { name: 'copying', copied: 100 },
      }),
    ).toEqual({ ...waiting, step: { name: 'copying', copied: 100 } });
  });

  it.each([
    ['WrongPasswordError', 'encrypted', 'locked'],
    ['UnknownError', 'plain', 'failed'],
    ['UpdateFailedError', 'encrypted', 'needs-recovery'],
    ['UpdateFailedError', 'plain', 'needs-recovery'],
  ] as const)(
    'if %s causes opening in %s mode to fail, then the startup status becomes %s',
    (name, mode, status) => {
      expect(startupReducer(openingState(mode), failed(name)).status).toBe(
        status,
      );
    },
  );

  it('when a user edits the password, then the startup error is cleared without changing the status', () => {
    const edited: StartupAction = { type: 'PASSWORD_EDITED' };

    expect(
      startupReducer({ status: 'locked', error: 'wrong' }, edited),
    ).toEqual({ status: 'locked' });
    expect(
      startupReducer({ status: 'needs-recovery', mode: 'encrypted' }, edited),
    ).toEqual({
      status: 'needs-recovery',
      mode: 'encrypted',
    });
  });

  it.each<StartupAction>([
    { type: 'ENCRYPTION_CHECKED', mode: 'encrypted' },
    { type: 'CANNOT_START', message: 'late' },
    { type: 'PASSWORD_EDITED' },
    { type: 'PASSWORD_SUBMITTED' },
    { type: 'PROGRESS', step: { name: 'starting' } },
    failed('WrongPasswordError'),
  ])(
    'if $type arrives after the app is ready, then the ready startup state is kept unchanged',
    (action) => {
      const ready: StartupState = { status: 'ready', db };

      expect(startupReducer(ready, action)).toBe(ready);
    },
  );
});
