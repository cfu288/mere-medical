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

/** Hold before opening the database so replacements do not drop saves here. */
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

/** Reloads this tab when another tab takes the exclusive lock, discarding unsaved input here. */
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
 * Asks other Mere tabs to reload, acquires the exclusive database lock, and
 * runs `operation`. This tab can call it while holding the shared lock from
 * `acquireSharedTabLock`. It requests the shared lock again after `operation`
 * finishes or fails.
 *
 * @param operation Async work to run while no other tab can use the database.
 * @returns Resolves to the value returned by `operation`.
 * @throws `OtherTabsOpenError` If other tabs keep the lock past the timeout,
 * without running `operation`.
 */
export async function withExclusiveTabLock<T>(
  operation: () => Promise<T>,
): Promise<T> {
  const channel = new BroadcastChannel(RELOAD_CHANNEL);
  channel.postMessage({ from: TAB_ID });
  channel.close();
  let isLockAcquired = false;
  const lockRequest = navigator.locks.request(
    TAB_LOCK,
    { mode: 'exclusive', signal: AbortSignal.timeout(OTHER_TABS_TIMEOUT_MS) },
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
