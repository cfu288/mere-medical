import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { installFakeBrowserStorage } from '../test-utils/fakeBrowserStorage';
import { saveStorageState } from '../test-utils/storageState';
import {
  readStorageState,
  storageStateReducer,
  UnknownStorageStateError,
  updateStorageState,
  type StorageAction,
  type StorageState,
} from './storageState';

const rxDb13Database = {
  mode: 'plain',
  fingerprint: { file: 'before' },
} as const;
const plain = { mode: 'plain', slot: 0 } as const;
const encrypted = { mode: 'encrypted', slot: 0 } as const;

const copying: StorageState = { ...plain, phase: 'copying', attempts: 1 };
const ready: StorageState = {
  ...plain,
  phase: 'ready',
  rxDb13Database,
};
const unconfirmed: StorageState = {
  ...encrypted,
  phase: 'unconfirmed',
  expectedCounts: { user_documents: 1 },
  previous: plain,
  rxDb13Database,
};

const actions: StorageAction[] = [
  { type: 'STARTED_EMPTY', mode: 'plain' },
  { type: 'COPY_STARTED', mode: 'plain' },
  { type: 'COPY_POSTPONED' },
  { type: 'COPY_RETRIED' },
  { type: 'COPY_SOURCE_CHANGED', mode: 'encrypted' },
  { type: 'COPY_FINISHED', rxDb13Database },
  { type: 'SWITCHED', to: encrypted, expectedCounts: { user_documents: 1 } },
  { type: 'SWITCH_CONFIRMED' },
  { type: 'SWITCH_UNDONE' },
  { type: 'RXDB13_DELETED' },
];

function diagramFromReducer(): string {
  const reached: (StorageState | undefined)[] = [undefined];
  const arrows: Record<string, string[]> = {};
  for (const state of reached) {
    for (const action of actions) {
      let next: StorageState;
      try {
        next = storageStateReducer(state, action);
      } catch {
        continue;
      }
      if (!reached.some((known) => known?.phase === next.phase)) {
        reached.push(next);
      }
      const arrow = `${state?.phase ?? '[*]'} --> ${next.phase}`;
      arrows[arrow] = [...(arrows[arrow] ?? []), action.type];
    }
  }
  const lines = Object.entries(arrows).map(
    ([arrow, types]) => `  ${arrow}: ${types.join(', ')}`,
  );
  return ['stateDiagram-v2', ...lines].join('\n');
}

describe('storage state', () => {
  it('if a developer changes actions in storageStateReducer, then the test actions list matches them in order', () => {
    const source = readFileSync(join(__dirname, 'storageState.ts'), 'utf8');
    const reducerCases = source.match(/(?<=case ')[A-Z0-9_]+(?=')/g);

    expect(actions.map((action) => action.type)).toEqual(reducerCases);
  });

  it('if a developer changes transitions in storageStateReducer, then the README diagram matches them', () => {
    const readme = readFileSync(join(__dirname, 'README.md'), 'utf8');
    const diagram = readme.match(/```mermaid\n([\s\S]*?)\n```/)?.[1];

    expect(diagram).toBe(diagramFromReducer());
  });

  it.each<[string, StorageState | undefined, object]>([
    [
      'nothing saved',
      undefined,
      {
        STARTED_EMPTY: { ...plain, phase: 'ready' },
        COPY_STARTED: { ...plain, phase: 'copying', attempts: 1 },
        COPY_SOURCE_CHANGED: { ...encrypted, phase: 'copying', attempts: 0 },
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
        COPY_FINISHED: { ...plain, phase: 'ready', rxDb13Database },
      },
    ],
    [
      'ready',
      ready,
      {
        SWITCHED: unconfirmed,
        RXDB13_DELETED: { ...plain, phase: 'ready' },
      },
    ],
    [
      'unconfirmed',
      unconfirmed,
      {
        SWITCH_CONFIRMED: { ...encrypted, phase: 'ready', rxDb13Database },
        SWITCH_UNDONE: { ...plain, phase: 'ready', rxDb13Database },
        RXDB13_DELETED: { ...unconfirmed, rxDb13Database: undefined },
      },
    ],
  ])(
    'if storageStateReducer runs from %s, then only the allowed transitions succeed',
    (_name, state, allowed) => {
      const moves: Record<string, StorageState> = {};
      for (const action of actions) {
        try {
          moves[action.type] = storageStateReducer(state, action);
        } catch (e) {
          expect((e as Error).message).toMatch(/is not allowed from/);
        }
      }

      expect(moves).toEqual(allowed);
    },
  );

  describe('on disk', () => {
    beforeEach(installFakeBrowserStorage);

    it('if an action is not allowed from the saved state, then updateStorageState throws and keeps the state', async () => {
      await saveStorageState(ready);

      await expect(
        updateStorageState({ type: 'SWITCH_CONFIRMED' }),
      ).rejects.toThrow('SWITCH_CONFIRMED is not allowed from ready');

      expect(await readStorageState()).toEqual(ready);
    });

    it('if two updateStorageState calls run concurrently, then both changes are saved on disk', async () => {
      await saveStorageState(ready);

      await Promise.all([
        updateStorageState({ type: 'RXDB13_DELETED' }),
        updateStorageState({
          type: 'SWITCHED',
          to: encrypted,
          expectedCounts: { user_documents: 1 },
        }),
      ]);

      expect(await readStorageState()).toEqual({
        ...unconfirmed,
        rxDb13Database: undefined,
      });
    });

    it.each([
      { ...plain, phase: 'from the future' },
      { ...encrypted, phase: 'unconfirmed', expectedCounts: {} },
      { mode: 'plain', phase: 'ready' },
      'ready',
    ])(
      'if disk contains unknown state %j, then reading or updating throws UnknownStorageStateError',
      async (saved) => {
        await saveStorageState(saved);

        await expect(readStorageState()).rejects.toBeInstanceOf(
          UnknownStorageStateError,
        );
        await expect(
          updateStorageState({ type: 'RXDB13_DELETED' }),
        ).rejects.toBeInstanceOf(UnknownStorageStateError);
      },
    );
  });
});
