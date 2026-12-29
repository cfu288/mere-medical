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
  openDatabaseInSlot,
  sameDatabase,
  type AppDatabase,
} from './database';
import {
  copyRxDb13Records,
  rxDb13HasRecords,
  deleteRxDb13DatabaseIfSafe,
  type OnProgress,
} from './rxDb13/copyRxDb13Records';
import { WrongPasswordError } from './rowStore';
import {
  EncryptionModeChangedError,
  readStorageState,
  updateStorageState,
  type DatabaseCredentials,
  type DatabaseId,
  type EncryptionMode,
  type StorageState,
} from './storageState';

/** Held during startup to keep tabs from copying or deleting databases at the same time. */
export const START_LOCK = 'mere-start';

export class SwitchUndoneError extends Error {
  constructor() {
    super(
      'could not open or verify the new database; restored the previous one',
    );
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

/** Returns the active encryption mode; `wasEncryptedBeforeUpdate` only breaks ties before first open. */
export async function readEncryptionMode(
  wasEncryptedBeforeUpdate: boolean,
): Promise<EncryptionMode> {
  const state = await readStorageState();
  if (state) {
    return state.mode;
  }
  // `wasEncryptedBeforeUpdate` comes from localStorage and can be out of date.
  const hasPlainRecords = await rxDb13HasRecords('plain');
  const hasEncryptedRecords = await rxDb13HasRecords('encrypted');
  if (hasPlainRecords !== hasEncryptedRecords) {
    return hasPlainRecords ? 'plain' : 'encrypted';
  }
  return wasEncryptedBeforeUpdate ? 'encrypted' : 'plain';
}

/** Opens the active database. Hold `acquireSharedTabLock` or `withExclusiveTabLock` first; reload on `EncryptionModeChangedError` or `SwitchUndoneError`. */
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
      const hasRxDb13Records =
        (await rxDb13HasRecords('plain')) ||
        (await rxDb13HasRecords('encrypted'));
      if (hasRxDb13Records) {
        return copyRxDb13Records(credentials, state, onProgress);
      }
      const db = await openDatabaseInSlot(0, credentials);
      await updateStorageState({ type: 'STARTED_EMPTY', mode });
      return db;
    }

    case 'copying':
      return copyRxDb13Records(credentials, state, onProgress);

    case 'unconfirmed': {
      const db = await openAndVerifySwitch(state, credentials);
      try {
        // Throw on failed deletion so a password change can report that the old copy is still there.
        await deleteDatabasesExcept(state);
      } catch (e) {
        await closeDatabase(db);
        throw e;
      }
      await deleteRxDb13DatabaseIfSafe(db).catch(console.error);
      return db;
    }

    case 'ready': {
      const db = await openDatabaseInSlot(state.slot, credentials);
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
    db = await openDatabaseInSlot(state.slot, credentials);
    if (await hasExpectedCounts(db, state.expectedCounts)) {
      // Commit before deleting old databases so a crash mid-delete cannot revert to a half-deleted copy.
      await updateStorageState({ type: 'SWITCH_CONFIRMED' });
      return db;
    }
  } catch (e) {
    // Let the user retry a wrong password instead of reverting the switch.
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

/** Opens an empty slot 0 database in `credentials.mode`; callers must hold `withExclusiveTabLock`. */
export async function createOtherModeDatabase(
  credentials: DatabaseCredentials,
): Promise<AppDatabase> {
  if ((await readStorageState())?.mode === credentials.mode) {
    throw new Error(`the ${credentials.mode} database is in use`);
  }
  await deleteDatabase({ mode: credentials.mode, slot: 0 });
  return openDatabaseInSlot(0, credentials);
}

export async function assertIsCurrentDatabase(db: AppDatabase): Promise<void> {
  const state = await readStorageState();
  if (state && databaseNameOf(state) !== db.name) {
    throw new Error('your records were just replaced, reload Mere first');
  }
}

/** Opens a fresh database in the unused slot; callers must hold `withExclusiveTabLock`. */
export async function createReplacementDatabase(
  current: AppDatabase,
): Promise<AppDatabase> {
  await assertIsCurrentDatabase(current);
  const from = databaseIdOf(current.name);
  if (!from) {
    throw new Error(`${current.name} is not one of Mere's databases`);
  }
  const id: DatabaseId = { mode: from.mode, slot: from.slot === 0 ? 1 : 0 };
  await deleteDatabase(id);
  if (id.mode === 'plain') {
    return openDatabaseInSlot(id.slot, { mode: 'plain' });
  }
  return createEncryptedWithSameKey(current, id);
}

/** Verifies the new database and deletes the old one; hold `withExclusiveTabLock` and close open databases first. */
export async function finishSwitch(
  credentials: DatabaseCredentials,
): Promise<void> {
  await closeDatabase(await openAppDatabase(credentials));
}

/** Points startup at `target`; callers must hold `withExclusiveTabLock`. */
export async function switchToDatabase(target: AppDatabase): Promise<void> {
  const to = databaseIdOf(target.name);
  if (!to) {
    throw new Error(`${target.name} is not one of Mere's databases`);
  }
  await flushDatabase(target);
  await updateStorageState({
    type: 'SWITCHED',
    to,
    expectedCounts: await collectionCounts(target),
  });
}
