/* eslint-disable @typescript-eslint/no-explicit-any */
// New databases are built beside the current one; the old copy is deleted
// only after the new one opens with the expected record counts.
import {
  ALL_DATABASE_IDS,
  closeDatabase,
  collectionCounts,
  databaseExists,
  databaseIdOf,
  createEncryptedWithSameKey,
  deleteDatabase,
  databaseNameOf,
  flushDatabase,
  openDatabase,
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

/** Held during startup to keep tabs from copying or deleting databases at the same time. */
export const START_LOCK = 'mere-start';

/** Reload when caught; the restored database may use a different encryption mode. */
export class SwitchUndoneError extends Error {
  constructor() {
    super('the last change did not survive a crash; it was undone');
    this.name = 'SwitchUndoneError';
  }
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
  const state = await readStorageState();
  if (state) {
    return state.mode;
  }
  if (wasEncryptedBeforeUpdate) {
    return 'encrypted';
  }
  // Damaged settings reset to unencrypted; avoid opening empty if encrypted RxDB 13 records exist.
  const onlyEncryptedRecords =
    !(await rxDb13HasRecords('plain')) && (await rxDb13HasRecords('encrypted'));
  return onlyEncryptedRecords ? 'encrypted' : 'plain';
}

export async function openAppDatabase(
  credentials: DatabaseCredentials,
  onProgress: OnProgress = () => undefined,
): Promise<AppDatabase> {
  return await navigator.locks.request(START_LOCK, () =>
    openFromStorageState(credentials, onProgress),
  );
}

async function openFromStorageState(
  credentials: DatabaseCredentials,
  onProgress: OnProgress,
): Promise<AppDatabase> {
  const { mode } = credentials;
  const state = await readStorageState();
  if (state && state.mode !== mode) {
    throw new EncryptionModeChangedError();
  }

  switch (state?.phase) {
    case undefined: {
      if (await rxDb13HasRecords(mode)) {
        return copyRxDb13Records(credentials, state, onProgress);
      }
      const db = await openDatabase(0, credentials);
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
      const db = await openDatabase(state.slot, credentials);
      await deleteDatabasesExcept(state).catch(console.error);
      await deleteRxDb13DatabaseIfSafe(db).catch(console.error);
      return db;
    }
  }
}

async function deleteDatabasesExcept(databaseInUse: DatabaseId) {
  for (const id of ALL_DATABASE_IDS) {
    if (!sameDatabase(id, databaseInUse) && (await databaseExists(id))) {
      await deleteDatabase(id);
    }
  }
}

async function openAndVerifySwitch(
  state: Extract<StorageState, { phase: 'unconfirmed' }>,
  credentials: DatabaseCredentials,
): Promise<AppDatabase> {
  let db: AppDatabase | undefined;
  try {
    db = await openDatabase(state.slot, credentials);
    if (await hasExpectedCounts(db, state.expectedCounts)) {
      // Commit before deleting old databases so a crash mid-delete cannot revert to a half-deleted copy.
      await updateStorageState({ type: 'SWITCH_CONFIRMED' });
      return db;
    }
  } catch (e) {
    if (e instanceof WrongPasswordError) {
      throw e;
    }
    console.error(e);
  }
  if (db) {
    await closeDatabase(db);
  }
  await updateStorageState({ type: 'SWITCH_UNDONE' });
  throw new SwitchUndoneError();
}

/** Prepares an empty database in the opposite encryption mode for toggling password protection. */
export async function createOtherModeDatabase(
  credentials: DatabaseCredentials,
): Promise<AppDatabase> {
  if ((await readStorageState())?.mode === credentials.mode) {
    throw new Error(`the ${credentials.mode} database is in use`);
  }
  await deleteDatabase({ mode: credentials.mode, slot: 0 });
  return openDatabase(0, credentials);
}

export async function assertIsCurrentDatabase(db: AppDatabase): Promise<void> {
  const state = await readStorageState();
  if (state && databaseNameOf(state) !== db.name) {
    throw new Error('your records were just replaced, reload Mere first');
  }
}

/** Opens a fresh database in the other slot so a backup import can run without risking current records. */
export async function createReplacementDatabase(
  current: AppDatabase,
): Promise<AppDatabase> {
  await assertIsCurrentDatabase(current);
  const from = databaseIdOf(current.name);
  if (!from) {
    throw new Error(`${current.name} is not a stored copy`);
  }
  const id: DatabaseId = { mode: from.mode, slot: from.slot === 0 ? 1 : 0 };
  await deleteDatabase(id);
  if (id.mode === 'plain') {
    return openDatabase(id.slot, { mode: 'plain' });
  }
  return createEncryptedWithSameKey(current, id);
}

/**
 * Verifies the new database and deletes the old one immediately instead of waiting for the next startup.
 * Close both databases before calling; RxDB cannot open the same database twice.
 */
export async function finishSwitch(
  credentials: DatabaseCredentials,
): Promise<void> {
  await closeDatabase(await openAppDatabase(credentials));
}

/** Switches startup to `target`. Copy all records into it first; the next open deletes the previous database. */
export async function switchToDatabase(target: AppDatabase): Promise<void> {
  const to = databaseIdOf(target.name);
  if (!to) {
    throw new Error(`${target.name} is not a stored copy`);
  }
  await flushDatabase(target);
  await updateStorageState({
    type: 'SWITCHED',
    to,
    expectedCounts: await collectionCounts(target),
  });
}
