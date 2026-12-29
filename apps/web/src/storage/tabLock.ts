const TAB_LOCK = 'mere-db';
const RELOAD_CHANNEL = 'mere-app';
const OTHER_TABS_TIMEOUT_MS = 15_000;
// BroadcastChannel delivers to other instances in the same tab too.
const TAB_ID = Math.random().toString(36).slice(2);

let releaseSharedLock: (() => void) | undefined;

export class OtherTabsOpenError extends Error {
  constructor() {
    super('another Mere tab did not close or reload in time');
    this.name = 'OtherTabsOpenError';
  }
}

/**
 * Must be held before opening the database, or records saved here can be lost
 * during a replacement. Held until this tab closes or reloads, or until
 * `withExclusiveTabLock` temporarily releases it.
 */
export function acquireSharedTabLock(): Promise<void> {
  if (releaseSharedLock) {
    return Promise.resolve();
  }
  return new Promise((granted, refused) => {
    navigator.locks
      .request(TAB_LOCK, { mode: 'shared' }, () => {
        granted();
        return new Promise<void>((release) => (releaseSharedLock = release));
      })
      .catch(refused);
  });
}

/**
 * Reloads this tab when another tab requests an exclusive lock, discarding
 * any unsaved input here so this tab releases its shared lock.
 */
export function reloadWhenAnotherTabAsks(): void {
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
 * Asks other open tabs to reload so they drop their shared locks, then runs
 * `operation` under an exclusive lock. Throws `OtherTabsOpenError` if any tab
 * fails to close or reload within `timeoutMs`.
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
  // Queue the exclusive request before releasing the shared lock so another tab cannot slip in.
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
