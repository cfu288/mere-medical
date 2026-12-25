import { installFakeBrowserStorage } from '../../../test-utils/fakeBrowserStorage';
import { saveStorageState } from '../../../test-utils/storageState';
import {
  readStorageState,
  storageStateReducer,
  UnknownStorageStateError,
  updateStorageState,
  type StorageAction,
  type StorageState,
} from './storageState';

const legacy = { mode: 'plain', fingerprint: 'before' } as const;
const plain = { mode: 'plain', slot: 0 } as const;
const encrypted = { mode: 'encrypted', slot: 0 } as const;

const copying: StorageState = { ...plain, phase: 'copying', attempts: 1 };
const ready: StorageState = { ...plain, phase: 'ready', legacy };
const unconfirmed: StorageState = {
  ...encrypted,
  phase: 'unconfirmed',
  expectedCounts: { user_documents: 1 },
  previous: plain,
  legacy,
};

const actions: StorageAction[] = [
  { type: 'STARTED_EMPTY', mode: 'plain' },
  { type: 'COPY_STARTED', mode: 'plain' },
  { type: 'COPY_POSTPONED' },
  { type: 'COPY_RETRIED' },
  { type: 'COPY_SOURCE_CHANGED', mode: 'encrypted' },
  { type: 'COPY_FINISHED', legacy },
  { type: 'SWITCHED', to: encrypted, expectedCounts: { user_documents: 1 } },
  { type: 'SWITCH_CONFIRMED' },
  { type: 'SWITCH_UNDONE' },
  { type: 'LEGACY_DELETED' },
];

describe('storage state', () => {
  it.each<[string, StorageState | undefined, object]>([
    [
      'nothing saved',
      undefined,
      {
        STARTED_EMPTY: { ...plain, phase: 'ready' },
        COPY_STARTED: { ...plain, phase: 'copying', attempts: 1 },
      },
    ],
    [
      'copying',
      copying,
      {
        STARTED_EMPTY: { ...plain, phase: 'ready' },
        COPY_STARTED: { ...plain, phase: 'copying', attempts: 2 },
        COPY_POSTPONED: { ...plain, phase: 'copying', attempts: 0 },
        COPY_RETRIED: { ...plain, phase: 'copying', attempts: 0 },
        COPY_SOURCE_CHANGED: { ...encrypted, phase: 'copying', attempts: 0 },
        COPY_FINISHED: { ...plain, phase: 'ready', legacy },
      },
    ],
    [
      'ready',
      ready,
      {
        SWITCHED: unconfirmed,
        LEGACY_DELETED: { ...plain, phase: 'ready' },
      },
    ],
    [
      'unconfirmed',
      unconfirmed,
      {
        SWITCH_CONFIRMED: { ...encrypted, phase: 'ready', legacy },
        SWITCH_UNDONE: { ...plain, phase: 'ready', legacy },
        LEGACY_DELETED: { ...unconfirmed, legacy: undefined },
      },
    ],
  ])('allows only these moves from: %s', (_name, state, allowed) => {
    const moves: Record<string, StorageState> = {};
    for (const action of actions) {
      try {
        moves[action.type] = storageStateReducer(state, action);
      } catch (e) {
        expect((e as Error).message).toMatch(/is not allowed from/);
      }
    }

    expect(moves).toEqual(allowed);
  });

  describe('on disk', () => {
    beforeEach(installFakeBrowserStorage);

    it('is absent on a first start', async () => {
      expect(await readStorageState()).toBeUndefined();
    });

    it('keeps the result of each action', async () => {
      await updateStorageState({ type: 'COPY_STARTED', mode: 'plain' });
      await updateStorageState({ type: 'COPY_FINISHED', legacy });

      expect(await readStorageState()).toEqual(ready);
    });

    it('does not change when an action is not allowed', async () => {
      await saveStorageState(ready);

      await expect(
        updateStorageState({ type: 'SWITCH_CONFIRMED' }),
      ).rejects.toThrow('SWITCH_CONFIRMED is not allowed from ready');

      expect(await readStorageState()).toEqual(ready);
    });

    it('applies two overlapping changes, losing neither', async () => {
      await saveStorageState(ready);

      await Promise.all([
        updateStorageState({ type: 'LEGACY_DELETED' }),
        updateStorageState({
          type: 'SWITCHED',
          to: encrypted,
          expectedCounts: { user_documents: 1 },
        }),
      ]);

      expect(await readStorageState()).toEqual({
        ...unconfirmed,
        legacy: undefined,
      });
    });

    it.each([
      { ...plain, phase: 'from the future' },
      { ...encrypted, phase: 'unconfirmed', expectedCounts: {} },
      { mode: 'plain', phase: 'ready' },
      'ready',
    ])('refuses a state it does not know: %j', async (saved) => {
      await saveStorageState(saved);

      await expect(readStorageState()).rejects.toBeInstanceOf(
        UnknownStorageStateError,
      );
      await expect(
        updateStorageState({ type: 'LEGACY_DELETED' }),
      ).rejects.toBeInstanceOf(UnknownStorageStateError);
    });
  });
});
