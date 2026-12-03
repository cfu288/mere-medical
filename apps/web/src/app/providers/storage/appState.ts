import { committed, request } from './idb';

/**
 * The one durable record of which database this device uses.
 *
 * It lives in its own IndexedDB database and is written with strict
 * durability, because the facts it holds must survive a crash that later
 * deletes depend on: localStorage can lose a recent write on a kill while an
 * IndexedDB delete made after it is already on disk.
 *
 * States and transitions:
 * - no record: first start of this storage format. The mode comes from the
 *   previous release's setting.
 * - copying: the selected database may hold a partial copy of the data from
 *   before the upgrade. The next start deletes it and copies again.
 * - ready: the selected database is the truth. Nothing is copied again.
 * - cleanup: copies made obsolete by the write that listed them (an
 *   encryption change or a backup import). They are deleted at the next
 *   start, after the newly selected copy passed `verify`; never before the
 *   record that lists them is durable. When the check fails, the previous
 *   copy is selected again and the failed one is deleted instead.
 */
export type Mode = 'plain' | 'encrypted';
export type Slot = 0 | 1;
/** One stored database: a mode and one of its two names. */
export type CopyId = `${Mode}:${Slot}`;
export type Cleanup = CopyId | 'legacy-plain';
export type AppState = {
  mode: Mode;
  /** which of the mode's two database names is the active one; 0 when absent */
  slot?: Slot;
  phase: 'copying' | 'ready';
  /** copies started since the last one that finished */
  attempts: number;
  /**
   * The pre-upgrade data this database was copied from: the mode it was in
   * and its fingerprint at that time. It keeps describing that data after
   * the user changes mode.
   */
  legacy?: { mode: Mode; fingerprint: string };
  cleanup: Cleanup[];
  /**
   * Set by an encryption change or a backup import: how many documents each
   * collection of the newly selected copy must hold. The next start checks
   * it before it deletes the copies in `cleanup`, because a crash can lose
   * writes that were acknowledged but not yet flushed.
   */
  verify?: Record<string, number>;
  /** the copy to go back to when that check fails */
  previous?: { mode: Mode; slot: Slot };
};

const DB = 'mere_app_state';
const STORE = 'state';
const KEY = 'app';

function open(): Promise<IDBDatabase> {
  return new Promise((resolve, reject) => {
    const req = indexedDB.open(DB, 1);
    req.onupgradeneeded = () => req.result.createObjectStore(STORE);
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
}

export async function readAppState(): Promise<AppState | undefined> {
  const db = await open();
  try {
    return await request(db.transaction(STORE).objectStore(STORE).get(KEY));
  } finally {
    db.close();
  }
}

export async function writeAppState(state: AppState): Promise<void> {
  const db = await open();
  try {
    const tx = db.transaction(STORE, 'readwrite', { durability: 'strict' });
    tx.objectStore(STORE).put(state, KEY);
    await committed(tx);
  } finally {
    db.close();
  }
}
