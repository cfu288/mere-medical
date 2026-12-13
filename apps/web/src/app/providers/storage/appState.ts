import { committed, request } from './idb';

/**
 * Durable active-database record. Uses strict-durability IndexedDB because
 * localStorage can lose a write on crash after a subsequent IDB delete lands.
 * - absent: first start; mode comes from previous release's setting.
 * - copying: active copy may be partial; next start deletes and recopies.
 * - ready: active copy is authoritative; never recopy.
 */
export type Mode = 'plain' | 'encrypted';
export type Slot = 0 | 1;
export type CopyId = `${Mode}:${Slot}`;
export type Cleanup = CopyId | 'legacy-plain';
export type AppState = {
  mode: Mode;
  /** Active slot; defaults to 0 when omitted. */
  slot?: Slot;
  phase: 'copying' | 'ready';
  attempts: number;
  /** Original pre-upgrade mode and fingerprint; stays unchanged across mode switches. */
  legacy?: { mode: Mode; fingerprint: string };
  cleanup: Cleanup[];
  /** Expected doc counts per collection; verified on next start before deleting cleanup. */
  verify?: Record<string, number>;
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
