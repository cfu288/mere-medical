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
 * Marks this tab as using the database, so no other tab replaces it while this
 * tab may save to it. Call it before opening the database, or records saved
 * here could be lost. It waits while another tab is replacing the database.
 */
export function acquireSharedTabLock(): Promise<void> {
  if (releaseSharedLock) {
    return Promise.resolve();
  }
  return new Promise((granted) => {
    navigator.locks.request(TAB_LOCK, { mode: 'shared' }, () => {
      granted();
      return new Promise<void>((release) => (releaseSharedLock = release));
    });
  });
}

/**
 * Reloads this tab when another tab is about to replace the database. Without
 * it, this tab would keep the database in use and the other tab would give up.
 * Call it once when the app loads.
 */
export function listenForReload(): void {
  if (typeof BroadcastChannel === 'undefined') {
    return;
  }
  new BroadcastChannel(RELOAD_CHANNEL).onmessage = (event) => {
    if (event.data?.from !== TAB_ID) {
      window.location.reload();
    }
  };
}

/**
 * Runs an operation that replaces the whole database, such as a backup import,
 * while no other tab uses it, so records saved in another tab are not lost.
 * It reloads the other tabs and throws OtherTabsOpenError without running the
 * operation if one stays open. It does not stop saves from this tab.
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
  if (releaseSharedLock) {
    releaseSharedLock();
    releaseSharedLock = undefined;
  }
  try {
    return (await lockRequest) as T;
  } catch (e) {
    if (!isLockAcquired) {
      throw new OtherTabsOpenError();
    }
    throw e;
  } finally {
    void acquireSharedTabLock();
  }
}
