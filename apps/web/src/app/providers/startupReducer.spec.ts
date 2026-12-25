import {
  startupReducer,
  type StartupAction,
  type StartupState,
} from './startupReducer';
import type { AppDatabase } from './storage/openDatabase';

const db = {} as AppDatabase;
const starting: StartupState = {
  status: 'opening',
  step: { name: 'starting' },
};
const failed = (name: string, mode: 'plain' | 'encrypted'): StartupAction => ({
  type: 'OPEN_FAILED',
  mode,
  error: Object.assign(new Error(), { name }),
});

describe('startup state', () => {
  it('starts a new try without the count from the failed one', () => {
    let state: StartupState = {
      status: 'opening',
      step: { name: 'copying', copied: 500 },
    };

    state = startupReducer(state, failed('QuotaExceededError', 'encrypted'));
    state = startupReducer(state, { type: 'OPEN' });

    expect(state).toEqual(starting);
  });

  it('stops asking to close tabs once it is copying', () => {
    const waiting: StartupState = {
      status: 'opening',
      step: { name: 'waiting-for-tabs', tabs: 2 },
    };

    expect(
      startupReducer(waiting, {
        type: 'PROGRESS',
        step: { name: 'copying', copied: 100 },
      }),
    ).toEqual({ status: 'opening', step: { name: 'copying', copied: 100 } });
  });

  it.each([
    ['WrongPasswordError', 'encrypted', 'locked'],
    ['UnknownError', 'plain', 'failed'],
    ['UpdateFailedError', 'encrypted', 'needs-recovery'],
    ['UpdateFailedError', 'plain', 'needs-recovery'],
  ] as const)('after %s (%s) it is %s', (name, mode, status) => {
    expect(startupReducer(starting, failed(name, mode)).status).toBe(status);
  });

  it('clears the error, and only the error, when the password is edited', () => {
    const edited: StartupAction = { type: 'PASSWORD_EDITED' };

    expect(
      startupReducer({ status: 'locked', error: 'wrong' }, edited),
    ).toEqual({ status: 'locked' });
    expect(startupReducer({ status: 'needs-recovery' }, edited)).toEqual({
      status: 'needs-recovery',
    });
  });

  it.each<StartupAction>([
    { type: 'MODE_FOUND', mode: 'encrypted' },
    { type: 'CANNOT_START', message: 'late' },
    { type: 'PASSWORD_EDITED' },
    { type: 'OPEN' },
    { type: 'PROGRESS', step: { name: 'starting' } },
    failed('WrongPasswordError', 'encrypted'),
  ])('keeps the app open whatever arrives late: $type', (action) => {
    const ready: StartupState = { status: 'ready', db };

    expect(startupReducer(ready, action)).toBe(ready);
  });
});
