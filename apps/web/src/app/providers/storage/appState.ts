import { committed, request } from './idb';

export type Mode = 'plain' | 'encrypted';
export type Slot = 0 | 1;
export type CopyId = `${Mode}:${Slot}`;
export type Cleanup = CopyId | 'legacy-plain';

/**
 * Names which database is active; README.md explains modes and slots.
 * Uses strict-durability IndexedDB: localStorage can lose a write on crash after an IDB delete.
 * - absent: first start; mode comes from previous release's setting.
 * - copying: active copy may be partial; next start deletes and recopies.
 * - ready: active copy is authoritative; never recopy.
 */
export type AppState = {
  mode: Mode;
  /** Selects which of the mode's two databases is active (defaults to 0 when omitted); a backup import builds the other and switches to it. */
  slot?: Slot;
  phase: 'copying' | 'ready';
  attempts: number;
  /** Pre-upgrade mode and fingerprint; cleared once deleted, rewritten on older restore. */
  legacy?: {
    mode: Mode;
    fingerprint: string;
    movedAt?: number;
    starts?: number;
  };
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
