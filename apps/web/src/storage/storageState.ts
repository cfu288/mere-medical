import { awaitTransaction, awaitRequest } from './idb';

export type EncryptionMode = 'plain' | 'encrypted';
export type Slot = 0 | 1;
export type DatabaseId = { mode: EncryptionMode; slot: Slot };
export type DatabaseCredentials =
  | { mode: 'plain' }
  | { mode: 'encrypted'; password: string };

/**
 * Describes the RxDB 13 database that Mere leaves on the device as a safety
 * net after it copies the records to a new database. Mere removes this entry
 * from the saved state once it deletes the old database.
 */
export type RxDb13Database = {
  mode: EncryptionMode;
  /**
   * Summarizes the contents of the old database when Mere copied it. Mere
   * deletes the old database only if this still matches, because a difference
   * means that a tab on the previous release may have saved records that the
   * new database lacks.
   */
  fingerprint: string;
};

/**
 * Mere can keep more than one database on the device at once while copying
 * records from an older version, turning password protection on or off, or
 * importing a backup. This state records which database to open and whether it
 * is complete, so an interrupted change never loses records. A database is
 * identified by its mode (`plain` or `encrypted`) and slot (`0` or `1`, so a
 * replacement can be built beside the one in use).
 *
 * - `copying`: records from the older version may be only partly copied, so the
 *   next start deletes this database and copies again.
 * - `unconfirmed`: Mere just switched to this database, so the next open checks
 *   it holds `expectedCounts`, or goes back to `previous`.
 * - `ready`: complete and in use, never recopied.
 */
export type StorageState = DatabaseId &
  (
    | { phase: 'copying'; attempts: number }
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
  | { type: 'COPY_POSTPONED' }
  | { type: 'COPY_RETRIED' }
  | { type: 'COPY_SOURCE_CHANGED'; mode: EncryptionMode }
  | { type: 'COPY_FINISHED'; rxDb13Database: RxDb13Database }
  | { type: 'SWITCHED'; to: DatabaseId; expectedCounts: Record<string, number> }
  | { type: 'SWITCH_CONFIRMED' }
  | { type: 'SWITCH_UNDONE' }
  | { type: 'RXDB13_DELETED' };

/**
 * Names the IndexedDB database that holds the storage state. Mere does not
 * use localStorage for it because localStorage can lose a write if the browser
 * crashes just after an IndexedDB delete.
 */
const STATE_IDB = 'mere_app_state';
const STATE_IDB_VERSION = 1;
const STATE_STORE = 'state';
const STATE_KEY = 'app';

/** Stops startup on an unknown state; treating it as unfinished would delete the records. */
export class UnknownStorageStateError extends Error {
  constructor() {
    super('the saved storage state is not one this version of Mere knows');
    this.name = 'UnknownStorageStateError';
  }
}

/**
 * Transitions the storage state. Any other move throws because carrying on
 * could delete the wrong database.
 *
 * - STARTED_EMPTY: empty | copying -> ready
 * - COPY_STARTED: empty | copying (same mode) -> copying
 * - COPY_POSTPONED: copying (attempts > 0) -> copying
 * - COPY_RETRIED: copying -> copying
 * - COPY_SOURCE_CHANGED: copying -> copying
 * - COPY_FINISHED: copying -> ready
 * - SWITCHED: ready -> unconfirmed
 * - SWITCH_CONFIRMED: unconfirmed -> ready
 * - SWITCH_UNDONE: unconfirmed -> ready
 * - RXDB13_DELETED: ready | unconfirmed -> same phase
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
      typeof rxDb13Database['fingerprint'] === 'string'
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
 * Reads, reduces, and writes in one transaction so overlapping changes cannot
 * undo each other.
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
