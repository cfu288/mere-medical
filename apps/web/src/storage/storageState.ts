// After a crash or reload, Mere must know which database holds the records
// and whether a copy or switch finished. Opening the wrong one could show
// missing records or delete the good database. This file saves that answer in
// IndexedDB and allows only the listed changes to it.

import { awaitTransaction, awaitRequest } from './idb';

export type EncryptionMode = 'plain' | 'encrypted';
export type Slot = 0 | 1;
/** `slot` lets Mere build a replacement beside the database in use. */
export type DatabaseId = { mode: EncryptionMode; slot: Slot };
export type DatabaseCredentials =
  | { mode: 'plain' }
  | { mode: 'encrypted'; password: string };

/** Maps each RxDB 13 database name to a summary of its contents. */
export type Fingerprint = Record<string, string>;

/**
 * Tracks the RxDB 13 database that Mere keeps on the device after copying
 * records to a new database. Mere removes this entry after deleting that
 * database.
 */
export type RxDb13Database = {
  mode: EncryptionMode;
  /**
   * Summarizes the RxDB 13 database when Mere copied it. Mere deletes that
   * database only if the fingerprint still matches. A mismatch means a tab
   * on the previous release may have saved records that the new database
   * lacks.
   */
  fingerprint: Fingerprint;
};

/**
 * Records which database to open and whether a copy or switch is complete.
 */
export type StorageState = DatabaseId &
  // Records may be only partly copied, so the next start deletes this
  // database and copies again.
  (| {
        phase: 'copying';
        // Counts copies that started but did not finish. Mere shows the
        // recovery screen after two.
        attempts: number;
      }
    // Mere just switched to this database. The next open checks the counts
    // and goes back to `previous` if they differ.
    | {
        phase: 'unconfirmed';
        expectedCounts: Record<string, number>;
        previous: DatabaseId;
        rxDb13Database?: RxDb13Database;
      }
    // The database is complete and in use.
    | { phase: 'ready'; rxDb13Database?: RxDb13Database }
  );

export type StorageAction =
  | { type: 'STARTED_EMPTY'; mode: EncryptionMode }
  | { type: 'COPY_STARTED'; mode: EncryptionMode }
  | { type: 'COPY_POSTPONED' }
  | { type: 'COPY_RETRIED' }
  | { type: 'COPY_SOURCE_CHANGED'; mode: EncryptionMode }
  | { type: 'COPY_FINISHED'; rxDb13Database: RxDb13Database }
  | { type: 'SWITCHED'; to: DatabaseId; expectedCounts: Record<string, number> }
  | { type: 'SWITCH_CONFIRMED' }
  | { type: 'SWITCH_UNDONE' }
  | { type: 'RXDB13_DELETED' };

/**
 * Not in localStorage, because a browser crash can lose a localStorage write.
 */
const STATE_IDB = 'mere_app_state';
const STATE_IDB_VERSION = 1;
const STATE_STORE = 'state';
const STATE_KEY = 'app';

/**
 * Stops startup, because treating an unknown state as unfinished would delete
 * the user's records.
 */
export class UnknownStorageStateError extends Error {
  constructor() {
    super('the saved storage state is not one this version of Mere knows');
    this.name = 'UnknownStorageStateError';
  }
}

/**
 * Invalid transitions throw because continuing could delete the wrong
 * database.
 */
export function storageStateReducer(
  state: StorageState | undefined,
  action: StorageAction,
): StorageState {
  switch (action.type) {
    case 'STARTED_EMPTY':
      if (state && state.phase !== 'copying') break;
      return { mode: action.mode, slot: 0, phase: 'ready' };

    case 'COPY_STARTED':
      if (!state)
        return { mode: action.mode, slot: 0, phase: 'copying', attempts: 1 };
      if (state.phase !== 'copying' || state.mode !== action.mode) break;
      return { ...state, attempts: state.attempts + 1 };

    case 'COPY_POSTPONED':
      if (state?.phase !== 'copying' || state.attempts === 0) break;
      return { ...state, attempts: state.attempts - 1 };

    case 'COPY_RETRIED':
      if (state?.phase !== 'copying') break;
      return { ...state, attempts: 0 };

    case 'COPY_SOURCE_CHANGED':
      if (state?.phase !== 'copying') break;
      return { mode: action.mode, slot: 0, phase: 'copying', attempts: 0 };

    case 'COPY_FINISHED':
      if (state?.phase !== 'copying') break;
      return {
        mode: state.mode,
        slot: state.slot,
        phase: 'ready',
        rxDb13Database: action.rxDb13Database,
      };

    case 'SWITCHED':
      if (state?.phase !== 'ready') break;
      return {
        ...action.to,
        phase: 'unconfirmed',
        expectedCounts: action.expectedCounts,
        previous: { mode: state.mode, slot: state.slot },
        rxDb13Database: state.rxDb13Database,
      };

    case 'SWITCH_CONFIRMED':
      if (state?.phase !== 'unconfirmed') break;
      return {
        mode: state.mode,
        slot: state.slot,
        phase: 'ready',
        rxDb13Database: state.rxDb13Database,
      };

    case 'SWITCH_UNDONE':
      if (state?.phase !== 'unconfirmed') break;
      return {
        ...state.previous,
        phase: 'ready',
        rxDb13Database: state.rxDb13Database,
      };

    case 'RXDB13_DELETED':
      if (state?.phase !== 'ready' && state?.phase !== 'unconfirmed') break;
      return { ...state, rxDb13Database: undefined };
  }
  throw new Error(
    `storage state: ${action.type} is not allowed from ${state?.phase ?? 'an empty state'}`,
  );
}

const isObject = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null;
const isDatabaseId = (value: unknown) =>
  isObject(value) &&
  (value['mode'] === 'plain' || value['mode'] === 'encrypted') &&
  (value['slot'] === 0 || value['slot'] === 1);

function isStorageState(value: unknown): value is StorageState {
  if (!isObject(value) || !isDatabaseId(value)) return false;
  const { rxDb13Database } = value;
  if (
    rxDb13Database !== undefined &&
    !(
      isObject(rxDb13Database) &&
      (rxDb13Database['mode'] === 'plain' ||
        rxDb13Database['mode'] === 'encrypted') &&
      isObject(rxDb13Database['fingerprint'])
    )
  )
    return false;
  switch (value['phase']) {
    case 'copying':
      return Number.isInteger(value['attempts']);
    case 'unconfirmed':
      return (
        isObject(value['expectedCounts']) && isDatabaseId(value['previous'])
      );
    case 'ready':
      return true;
    default:
      return false;
  }
}

function requireKnownState(saved: unknown): StorageState | undefined {
  if (saved === undefined || isStorageState(saved)) return saved;
  throw new UnknownStorageStateError();
}

function openStateIdb(): Promise<IDBDatabase> {
  return new Promise((resolve, reject) => {
    const req = indexedDB.open(STATE_IDB, STATE_IDB_VERSION);
    req.onupgradeneeded = () => req.result.createObjectStore(STATE_STORE);
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
}

export async function readStorageState(): Promise<StorageState | undefined> {
  const db = await openStateIdb();
  try {
    return requireKnownState(
      await awaitRequest(
        db.transaction(STATE_STORE).objectStore(STATE_STORE).get(STATE_KEY),
      ),
    );
  } finally {
    db.close();
  }
}

/**
 * Updates the state in one transaction so overlapping changes cannot undo each
 * other.
 */
export async function updateStorageState(action: StorageAction): Promise<void> {
  const db = await openStateIdb();
  try {
    const tx = db.transaction(STATE_STORE, 'readwrite', {
      durability: 'strict',
    });
    const store = tx.objectStore(STATE_STORE);
    const saved = await awaitRequest(store.get(STATE_KEY));
    store.put(storageStateReducer(requireKnownState(saved), action), STATE_KEY);
    await awaitTransaction(tx);
  } finally {
    db.close();
  }
}
