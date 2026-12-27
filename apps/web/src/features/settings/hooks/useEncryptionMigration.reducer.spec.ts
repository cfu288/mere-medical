import { encryptionMigrationReducer } from './useEncryptionMigration';

type State = Parameters<typeof encryptionMigrationReducer>[0];

const processingAt = (
  step: Extract<State, { status: 'processing' }>['step'],
): State => ({
  status: 'processing',
  encrypting: true,
  step,
});

describe('encryption migration state', () => {
  it('if migration actions are dispatched in order, then the state advances through every step to done', () => {
    let state: State = { status: 'idle' };

    state = encryptionMigrationReducer(state, {
      type: 'START',
      encrypting: true,
    });
    expect(state).toEqual(processingAt('checking'));
    state = encryptionMigrationReducer(state, { type: 'COPYING' });
    expect(state).toEqual(processingAt('copying'));
    state = encryptionMigrationReducer(state, { type: 'SOURCE_CLOSED' });
    expect(state).toEqual(processingAt('source-closed'));
    state = encryptionMigrationReducer(state, { type: 'SWITCHED' });
    expect(state).toEqual(processingAt('switched'));
    state = encryptionMigrationReducer(state, { type: 'SUCCEEDED' });
    expect(state).toEqual({ status: 'done' });
  });

  it.each([
    ['checking', false, false, /weren't changed.*try again/],
    ['copying', false, false, /weren't changed.*try again/],
    ['copying', true, true, /weren't changed.*Reload/],
    ['source-closed', false, true, /weren't changed.*Reload/],
    ['switched', false, true, /protection is on.*Reload/],
  ] as const)(
    'if migration fails during %s and cleanup failure is %s, then the failed state sets reload to %s',
    (step, cleanupFailed, needsReload, error) => {
      expect(
        encryptionMigrationReducer(processingAt(step), {
          type: 'FAILED',
          error: new Error(),
          cleanupFailed,
        }),
      ).toEqual({
        status: 'failed',
        needsReload,
        error: expect.stringMatching(error),
      });
    },
  );

  it('if the switch is undone from the switched step, then the state returns to source-closed', () => {
    expect(
      encryptionMigrationReducer(processingAt('switched'), {
        type: 'SWITCH_UNDONE',
      }),
    ).toEqual(processingAt('source-closed'));
  });

  it.each<State>([
    { status: 'done' },
    { status: 'failed', error: '', needsReload: true },
    processingAt('copying'),
  ])(
    'if migration is started from the $status state, then the current state is kept',
    (state) => {
      expect(
        encryptionMigrationReducer(state, { type: 'START', encrypting: true }),
      ).toBe(state);
    },
  );
});
