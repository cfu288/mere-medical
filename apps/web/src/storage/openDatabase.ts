/* eslint-disable @typescript-eslint/no-explicit-any */
import {
  ALL_COPIES,
  closeDatabase,
  copyExists,
  copyNamed,
  createEncryptedLike,
  deleteCopy,
  nameOf,
  openCopy,
  openOrCreateCopy,
  sameCopy,
  type AppDatabase,
} from './database';
import {
  copyLegacy,
  legacyHolds,
  ModeChangedError,
  retireLegacy,
  type OnProgress,
} from './legacy/copyLegacy';
import { WrongPasswordError } from './rowStore';
import {
  readStorageState,
  updateStorageState,
  type Access,
  type Copy,
  type Mode,
  type StorageState,
} from './storageState';

export const START_LOCK = 'mere-start';

export class ModeChangeLostError extends Error {
  constructor() {
    super('the last change did not survive a crash; it was undone');
    this.name = 'ModeChangeLostError';
  }
}

async function collectionCounts(
  db: AppDatabase,
): Promise<Record<string, number>> {
  const counts: Record<string, number> = {};
  for (const [name, collection] of Object.entries(db.collections)) {
    counts[name] = await (collection as any).count().exec();
  }
  return counts;
}

async function holdsCounts(db: AppDatabase, expected: Record<string, number>) {
  const actual = await collectionCounts(db);
  return Object.entries(expected).every(
    ([name, count]) => actual[name] === count,
  );
}

export async function selectedMode(previousSetting: boolean): Promise<Mode> {
  return (
    (await readStorageState())?.mode ??
    (previousSetting ? 'encrypted' : 'plain')
  );
}

/**
 * Opens the user's database at startup, one tab at a time. Finishes or undoes
 * any interrupted change before opening, and copies RxDB 13 records on the
 * first start after an update.
 */
export function openAppDatabase(
  access: Access,
  onProgress: OnProgress = () => undefined,
): Promise<AppDatabase> {
  return navigator.locks.request(START_LOCK, () =>
    start(access, onProgress),
  ) as unknown as Promise<AppDatabase>;
}

async function start(
  access: Access,
  onProgress: OnProgress,
): Promise<AppDatabase> {
  const { mode } = access;
  const state = await readStorageState();
  if (state && state.mode !== mode) throw new ModeChangedError();

  switch (state?.phase) {
    case undefined: {
      if (await legacyHolds(mode)) return copyLegacy(access, state, onProgress);
      const db = await openOrCreateCopy(0, access);
      await updateStorageState({ type: 'STARTED_EMPTY', mode });
      return db;
    }

    case 'copying':
      return copyLegacy(access, state, onProgress);

    case 'unconfirmed':
    case 'ready': {
      const verified =
        state.phase === 'unconfirmed' && (await openVerified(state, access));
      try {
        for (const copy of ALL_COPIES) {
          if (!sameCopy(copy, state) && (await copyExists(copy)))
            await deleteCopy(copy);
        }
      } catch (e) {
        if (verified) await closeDatabase(verified);
        throw e;
      }
      const db = verified || (await openOrCreateCopy(state.slot, access));
      await retireLegacy(db).catch(console.error);
      return db;
    }
  }
}

/**
 * Opens the database that Mere just switched to and checks its record counts.
 * Goes back to the previous database if that fails.
 */
async function openVerified(
  state: Extract<StorageState, { phase: 'unconfirmed' }>,
  access: Access,
): Promise<AppDatabase> {
  let db: AppDatabase | undefined;
  try {
    db = await openCopy(state.slot, access, false);
    if (db && (await holdsCounts(db, state.expectedCounts))) {
      // Confirm durably before deleting the old copy so a mid-delete crash cannot make Mere roll back to a half-deleted copy.
      await updateStorageState({ type: 'SWITCH_CONFIRMED' });
      return db;
    }
  } catch (e) {
    if (e instanceof WrongPasswordError) throw e;
    console.error(e);
  }
  if (db) await closeDatabase(db);
  await updateStorageState({ type: 'SWITCH_UNDONE' });
  throw new ModeChangeLostError();
}

/**
 * Starts turning password protection on or off by creating an empty database
 * of the other mode beside the current one, which stays in use. The caller
 * copies records into it; `commitDatabase` switches to it and
 * `finishModeChange` checks it and deletes the old one.
 */
export async function createOtherModeDatabase(
  access: Access,
): Promise<AppDatabase> {
  await deleteCopy({ mode: access.mode, slot: 0 });
  return openOrCreateCopy(0, access);
}

export async function assertSelected(db: AppDatabase): Promise<void> {
  const state = await readStorageState();
  if (state && nameOf(state) !== db.name) {
    throw new Error('your records were just replaced, reload Mere first');
  }
}

export async function createReplacementDatabase(
  current: AppDatabase,
): Promise<AppDatabase> {
  await assertSelected(current);
  const from = copyNamed(current.name);
  if (!from) throw new Error(`${current.name} is not a stored copy`);
  const copy: Copy = { mode: from.mode, slot: from.slot === 0 ? 1 : 0 };
  await deleteCopy(copy);
  if (copy.mode === 'plain')
    return openOrCreateCopy(copy.slot, { mode: 'plain' });
  return createEncryptedLike(current, copy);
}

export function finishModeChange(access: Access): Promise<void> {
  return navigator.locks.request(START_LOCK, async () => {
    await closeDatabase(await start(access, () => undefined));
  }) as unknown as Promise<void>;
}

export async function commitDatabase(target: AppDatabase): Promise<void> {
  const to = copyNamed(target.name);
  if (!to) throw new Error(`${target.name} is not a stored copy`);
  await updateStorageState({
    type: 'SWITCHED',
    to,
    expectedCounts: await collectionCounts(target),
  });
}
