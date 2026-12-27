// Turning password protection on or off, importing a backup, and starting empty
// replace the whole database. Without a lock, replacing the database deletes
// any record another tab saves to the old one after the copy. Every open tab
// holds a shared lock. The tab replacing the database asks the others to
// reload, and they wait for the lock until it finishes.
const TAB_LOCK = 'mere-db';
const RELOAD_CHANNEL = 'mere-app';
const OTHER_TABS_TIMEOUT_MS = 15_000;
/**
 * Lets a tab ignore its own reload message. BroadcastChannel also delivers
 * messages to other channel objects in the same tab.
 */
const TAB_ID = Math.random().toString(36).slice(2);

let releaseSharedLock: (() => void) | undefined;

export class OtherTabsOpenError extends Error {
  constructor() {
    super('another Mere tab did not close or reload in time');
    this.name = 'OtherTabsOpenError';
  }
}

/**
 * Marks this tab as using the database. Call it at startup before opening the
 * database. It waits while another tab is replacing the database.
 */
export function acquireSharedTabLock(): Promise<void> {
  if (releaseSharedLock) return Promise.resolve();
  return new Promise((granted) => {
    navigator.locks.request(TAB_LOCK, { mode: 'shared' }, () => {
      granted();
      return new Promise<void>((release) => (releaseSharedLock = release));
    });
  });
}

/**
 * Lets other tabs reload this tab before they replace the database. Call it
 * once when the app loads.
 */
export function listenForReload(): void {
  if (typeof BroadcastChannel === 'undefined') return;
  new BroadcastChannel(RELOAD_CHANNEL).onmessage = (event) => {
    if (event.data?.from !== TAB_ID) window.location.reload();
  };
}

/**
 * Runs a whole-database replacement, like a backup import, with no other Mere
 * tab using it. It reloads other tabs and throws OtherTabsOpenError without
 * running it if one stays open; it does not stop saves from this same tab.
 */
export async function withExclusiveTabLock<T>(
  operation: () => Promise<T>,
  timeoutMs = OTHER_TABS_TIMEOUT_MS,
): Promise<T> {
  const channel = new BroadcastChannel(RELOAD_CHANNEL);
  channel.postMessage({ from: TAB_ID });
  channel.close();
  let isLockAcquired = false;
  const lockRequest = navigator.locks.request(
    TAB_LOCK,
    { mode: 'exclusive', signal: AbortSignal.timeout(timeoutMs) },
    () => {
      isLockAcquired = true;
      return operation();
    },
  );
  // Release the shared lock after queuing the exclusive request so no other tab
  // can acquire a shared lock first.
  releaseSharedLock?.();
  releaseSharedLock = undefined;
  try {
    return (await lockRequest) as T;
  } catch (e) {
    if (!isLockAcquired) throw new OtherTabsOpenError();
    throw e;
  } finally {
    void acquireSharedTabLock();
  }
}
