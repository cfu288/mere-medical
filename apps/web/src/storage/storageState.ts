import { awaitTransaction, awaitRequest } from './idb';

export type EncryptionMode = 'plain' | 'encrypted';
export type Slot = 0 | 1;
/**
 * Two slots per mode let Mere build a replacement database while the current one stays in use.
 */
export type DatabaseId = { mode: EncryptionMode; slot: Slot };
export type DatabaseCredentials =
  | { mode: 'plain' }
  | { mode: 'encrypted'; password: string };

/**
 * Maps each RxDB 13 database name (or `'file'` when encrypted) to a summary
 * of its contents used to detect changes.
 */
export type Fingerprint = Record<string, string>;

/**
 * Metadata for the old RxDB 13 database kept on disk after copying.
 */
export type RxDb13Database = {
  mode: EncryptionMode;
  fingerprint: Fingerprint;
};

export type StorageState = DatabaseId &
  // Copying RxDB 13 records into this slot; it may be incomplete.
  (| {
        phase: 'copying';
        // Incremented when a copy starts; once it reaches the limit, startup
        // shows the recovery screen instead.
        attempts: number;
      }
    // Next open verifies the database opens with `expectedCounts` and reverts
    // to `previous` if it cannot open or counts differ, except on a wrong
    // password so the user can retry.
    | {
        phase: 'unconfirmed';
        expectedCounts: Record<string, number>;
        previous: DatabaseId;
        rxDb13Database?: RxDb13Database;
      }
    | { phase: 'ready'; rxDb13Database?: RxDb13Database }
  );

export type StorageAction =
  | { type: 'STARTED_EMPTY'; mode: EncryptionMode }
  | { type: 'COPY_STARTED'; mode: EncryptionMode }
  // Interrupted by an old tab; does not count as a failed attempt.
  | { type: 'COPY_POSTPONED' }
  | { type: 'COPY_RETRIED' }
  // Hit when RxDB 13 records exist only in the other mode (e.g. a user toggled
  // the password in a previous-release tab during the update); resets to that
  // mode so the page does not reload forever.
  | { type: 'COPY_SOURCE_CHANGED'; mode: EncryptionMode }
  | { type: 'COPY_FINISHED'; rxDb13Database: RxDb13Database }
  | { type: 'SWITCHED'; to: DatabaseId; expectedCounts: Record<string, number> }
  | { type: 'SWITCH_CONFIRMED' }
  | { type: 'SWITCH_UNDONE' }
  | { type: 'RXDB13_DELETED' };

// Stored in IndexedDB instead of localStorage because a crash can drop localStorage writes.
const STATE_IDB = 'mere_app_state';
const STATE_IDB_VERSION = 1;
const STATE_STORE = 'state';
const STATE_KEY = 'app';

export class EncryptionModeChangedError extends Error {
  constructor() {
    super('the encryption setting changed in another tab');
    this.name = 'EncryptionModeChangedError';
  }
}

/**
 * Thrown when saved state is unrecognized (e.g. from a newer version); do not
 * catch and fall back, or startup may delete records.
 */
export class UnknownStorageStateError extends Error {
  constructor() {
    super('the saved storage state is not one this version of Mere knows');
    this.name = 'UnknownStorageStateError';
  }
}

export function storageStateReducer(
  state: StorageState | undefined,
  action: StorageAction,
): StorageState {
  switch (action.type) {
    case 'STARTED_EMPTY':
      if (state && state.phase !== 'copying') {
        break;
      }
      return { mode: action.mode, slot: 0, phase: 'ready' };

    case 'COPY_STARTED':
      if (!state) {
        return { mode: action.mode, slot: 0, phase: 'copying', attempts: 1 };
      }
      if (state.phase !== 'copying' || state.mode !== action.mode) {
        break;
      }
      return { ...state, attempts: state.attempts + 1 };

    case 'COPY_POSTPONED':
      if (state?.phase !== 'copying' || state.attempts === 0) {
        break;
      }
      return { ...state, attempts: state.attempts - 1 };

    case 'COPY_RETRIED':
      if (state?.phase !== 'copying') {
        break;
      }
      return { ...state, attempts: 0 };

    case 'COPY_SOURCE_CHANGED':
      if (state && state.phase !== 'copying') {
        break;
      }
      return { mode: action.mode, slot: 0, phase: 'copying', attempts: 0 };

    case 'COPY_FINISHED':
      if (state?.phase !== 'copying') {
        break;
      }
      return {
        mode: state.mode,
        slot: state.slot,
        phase: 'ready',
        rxDb13Database: action.rxDb13Database,
      };

    case 'SWITCHED':
      if (state?.phase !== 'ready') {
        break;
      }
      return {
        ...action.to,
        phase: 'unconfirmed',
        expectedCounts: action.expectedCounts,
        previous: { mode: state.mode, slot: state.slot },
        rxDb13Database: state.rxDb13Database,
      };

    case 'SWITCH_CONFIRMED':
      if (state?.phase !== 'unconfirmed') {
        break;
      }
      return {
        mode: state.mode,
        slot: state.slot,
        phase: 'ready',
        rxDb13Database: state.rxDb13Database,
      };

    case 'SWITCH_UNDONE':
      if (state?.phase !== 'unconfirmed') {
        break;
      }
      return {
        ...state.previous,
        phase: 'ready',
        rxDb13Database: state.rxDb13Database,
      };

    case 'RXDB13_DELETED':
      if (state?.phase !== 'ready' && state?.phase !== 'unconfirmed') {
        break;
      }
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
  if (!isObject(value) || !isDatabaseId(value)) {
    return false;
  }
  const { rxDb13Database } = value;
  if (
    rxDb13Database !== undefined &&
    !(
      isObject(rxDb13Database) &&
      (rxDb13Database['mode'] === 'plain' ||
        rxDb13Database['mode'] === 'encrypted') &&
      isObject(rxDb13Database['fingerprint'])
    )
  ) {
    return false;
  }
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
  if (saved === undefined || isStorageState(saved)) {
    return saved;
  }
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
 * Reads, updates, and flushes storage state to disk in one transaction.
 * Throws an `Error` if `action` is not allowed from the current state, or
 * `UnknownStorageStateError` if the saved state is unrecognized.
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
