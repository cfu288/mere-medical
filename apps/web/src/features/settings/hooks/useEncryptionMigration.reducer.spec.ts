import { encryptionMigrationReducer } from './useEncryptionMigration';

type State = Parameters<typeof encryptionMigrationReducer>[0];

const at = (step: Extract<State, { status: 'processing' }>['step']): State => ({
  status: 'processing',
  encrypting: true,
  step,
});

describe('encryption migration state', () => {
  it('goes through every step in order', () => {
    let state: State = { status: 'idle' };

    state = encryptionMigrationReducer(state, {
      type: 'START',
      encrypting: true,
    });
    expect(state).toEqual(at('checking'));
    state = encryptionMigrationReducer(state, { type: 'COPYING' });
    expect(state).toEqual(at('copying'));
    state = encryptionMigrationReducer(state, { type: 'SOURCE_CLOSED' });
    expect(state).toEqual(at('source-closed'));
    state = encryptionMigrationReducer(state, { type: 'SWITCHED' });
    expect(state).toEqual(at('switched'));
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
    'a failure while %s (cleanup failed: %s) needs a reload: %s',
    (step, cleanupFailed, needsReload, error) => {
      expect(
        encryptionMigrationReducer(at(step), {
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

  it('says nothing changed when the switch was undone', () => {
    expect(
      encryptionMigrationReducer(at('switched'), { type: 'SWITCH_UNDONE' }),
    ).toEqual(at('source-closed'));
  });

  it.each<State>([
    { status: 'done' },
    { status: 'failed', error: '', needsReload: true },
    at('copying'),
  ])('cannot start from $status', (state) => {
    expect(
      encryptionMigrationReducer(state, { type: 'START', encrypting: true }),
    ).toBe(state);
  });
});
