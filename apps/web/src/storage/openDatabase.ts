/* eslint-disable @typescript-eslint/no-explicit-any */
// A crash or failed copy while replacing a database must not lose records.
// Mere builds the new database beside the old one and switches to it with one
// saved state change. It deletes the old database only after the new one opens
// with the expected record counts.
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

/**
 * Names the browser lock that a tab holds while it opens the database. Startup
 * can copy or delete databases, so tabs must start one at a time. All tabs
 * can use the database afterwards.
 */
export const START_LOCK = 'mere-start';

/**
 * Thrown when the new database is incomplete or does not open, so Mere went
 * back to the previous one. Reload the app, because the previous database
 * may use the other encryption mode.
 */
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

/**
 * Returns the encryption mode so startup knows whether to ask for a password.
 * Until Mere saves state, it uses the old setting, but asks anyway if only
 * password-protected RxDB 13 records exist because damaged settings reset to
 * 'no password' and Mere would open empty.
 */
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
  const onlyEncryptedRecords =
    !(await rxDb13HasRecords('plain')) && (await rxDb13HasRecords('encrypted'));
  return onlyEncryptedRecords ? 'encrypted' : 'plain';
}

/**
 * Opens the database that holds the user's records when the app starts. An
 * update or crash can leave the records in an old database or a switch
 * unfinished, so it first copies RxDB 13 records and finishes or undoes the
 * switch. Throws `SwitchUndoneError` if it goes back to the previous
 * database.
 */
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
      // Confirm the switch before deleting the old database so a crash during
      // deletion cannot revert Mere to a half-deleted copy.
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

/**
 * Creates an empty database to copy records into when password protection is
 * turned on or off, so the current one stays intact if the copy fails.
 * Throws if passed the mode in use.
 */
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

/**
 * Creates an empty database to import a backup into, so a failed import
 * leaves the current records intact. It reuses the current password so the
 * user does not have to type it. Mere keeps using the current database until
 * you call `switchToDatabase`.
 */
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
 * Checks the new database and deletes the old one now instead of on the next
 * start, so no unprotected copy remains after a user turns password
 * protection on. Close both databases first, because RxDB does not open the
 * same database twice. Throws `SwitchUndoneError` if Mere went back to the
 * old one.
 */
export async function finishSwitch(
  credentials: DatabaseCredentials,
): Promise<void> {
  await closeDatabase(await openAppDatabase(credentials));
}

/**
 * Marks the target database as the one Mere opens from now on. Copy all
 * records into it first, because the next open deletes the previous database.
 */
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
