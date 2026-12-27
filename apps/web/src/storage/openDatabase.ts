/* eslint-disable @typescript-eslint/no-explicit-any */
import {
  ALL_DATABASE_IDS,
  closeDatabase,
  databaseExists,
  databaseIdOf,
  createEncryptedWithSameKey,
  deleteDatabase,
  databaseNameOf,
  openDatabase,
  openOrCreateDatabase,
  sameDatabase,
  type AppDatabase,
} from './database';
import {
  copyRxDb13Records,
  rxDb13HasRecords,
  EncryptionModeChangedError,
  deleteRxDb13DatabaseIfSafe,
  type OnProgress,
} from './rxDb13/copyRxDb13Records';
import { WrongPasswordError } from './rowStore';
import {
  readStorageState,
  updateStorageState,
  type DatabaseCredentials,
  type DatabaseId,
  type EncryptionMode,
  type StorageState,
} from './storageState';

export const START_LOCK = 'mere-start';

export class SwitchUndoneError extends Error {
  constructor() {
    super('the last change did not survive a crash; it was undone');
    this.name = 'SwitchUndoneError';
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

async function hasExpectedCounts(
  db: AppDatabase,
  expected: Record<string, number>,
) {
  const actual = await collectionCounts(db);
  return Object.entries(expected).every(
    ([name, count]) => actual[name] === count,
  );
}

export async function readEncryptionMode(
  wasEncryptedBeforeUpdate: boolean,
): Promise<EncryptionMode> {
  return (
    (await readStorageState())?.mode ??
    (wasEncryptedBeforeUpdate ? 'encrypted' : 'plain')
  );
}

/**
 * Opens the user's database at startup, one tab at a time. Finishes or undoes
 * any interrupted change before opening, and copies RxDB 13 records on the
 * first start after an update.
 */
export function openAppDatabase(
  credentials: DatabaseCredentials,
  onProgress: OnProgress = () => undefined,
): Promise<AppDatabase> {
  return navigator.locks.request(START_LOCK, () =>
    openFromStorageState(credentials, onProgress),
  ) as unknown as Promise<AppDatabase>;
}

async function openFromStorageState(
  credentials: DatabaseCredentials,
  onProgress: OnProgress,
): Promise<AppDatabase> {
  const { mode } = credentials;
  const state = await readStorageState();
  if (state && state.mode !== mode) throw new EncryptionModeChangedError();

  switch (state?.phase) {
    case undefined: {
      if (await rxDb13HasRecords(mode))
        return copyRxDb13Records(credentials, state, onProgress);
      const db = await openOrCreateDatabase(0, credentials);
      await updateStorageState({ type: 'STARTED_EMPTY', mode });
      return db;
    }

    case 'copying':
      return copyRxDb13Records(credentials, state, onProgress);

    case 'unconfirmed': {
      const db = await openAndVerifySwitch(state, credentials);
      try {
        await deleteDatabasesExcept(state);
      } catch (e) {
        await closeDatabase(db);
        throw e;
      }
      await deleteRxDb13DatabaseIfSafe(db).catch(console.error);
      return db;
    }

    case 'ready': {
      await deleteDatabasesExcept(state);
      const db = await openOrCreateDatabase(state.slot, credentials);
      await deleteRxDb13DatabaseIfSafe(db).catch(console.error);
      return db;
    }
  }
}

async function deleteDatabasesExcept(databaseInUse: DatabaseId) {
  for (const id of ALL_DATABASE_IDS) {
    if (!sameDatabase(id, databaseInUse) && (await databaseExists(id)))
      await deleteDatabase(id);
  }
}

/**
 * Opens the database that Mere just switched to and checks its record counts.
 * Goes back to the previous database if that fails.
 */
async function openAndVerifySwitch(
  state: Extract<StorageState, { phase: 'unconfirmed' }>,
  credentials: DatabaseCredentials,
): Promise<AppDatabase> {
  let db: AppDatabase | undefined;
  try {
    db = await openDatabase(state.slot, credentials, false);
    if (db && (await hasExpectedCounts(db, state.expectedCounts))) {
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
  throw new SwitchUndoneError();
}

/**
 * Starts turning password protection on or off by creating an empty database
 * of the other mode beside the current one, which stays in use. The caller
 * copies records into it; `switchToDatabase` switches to it and
 * `finishSwitch` checks it and deletes the old one.
 */
export async function createOtherModeDatabase(
  credentials: DatabaseCredentials,
): Promise<AppDatabase> {
  await deleteDatabase({ mode: credentials.mode, slot: 0 });
  return openOrCreateDatabase(0, credentials);
}

export async function assertIsCurrentDatabase(db: AppDatabase): Promise<void> {
  const state = await readStorageState();
  if (state && databaseNameOf(state) !== db.name) {
    throw new Error('your records were just replaced, reload Mere first');
  }
}

export async function createReplacementDatabase(
  current: AppDatabase,
): Promise<AppDatabase> {
  await assertIsCurrentDatabase(current);
  const from = databaseIdOf(current.name);
  if (!from) throw new Error(`${current.name} is not a stored copy`);
  const id: DatabaseId = { mode: from.mode, slot: from.slot === 0 ? 1 : 0 };
  await deleteDatabase(id);
  if (id.mode === 'plain')
    return openOrCreateDatabase(id.slot, { mode: 'plain' });
  return createEncryptedWithSameKey(current, id);
}

export function finishSwitch(credentials: DatabaseCredentials): Promise<void> {
  return navigator.locks.request(START_LOCK, async () => {
    await closeDatabase(
      await openFromStorageState(credentials, () => undefined),
    );
  }) as unknown as Promise<void>;
}

export async function switchToDatabase(target: AppDatabase): Promise<void> {
  const to = databaseIdOf(target.name);
  if (!to) throw new Error(`${target.name} is not a stored copy`);
  await updateStorageState({
    type: 'SWITCHED',
    to,
    expectedCounts: await collectionCounts(target),
  });
}
