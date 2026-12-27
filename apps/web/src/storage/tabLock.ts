// Tabs hold a shared lock while running. An exclusive operation asks other tabs to
// reload and relies on the browser's Web Locks FIFO ordering so they wait until it finishes.
const TAB_LOCK = 'mere-db';
const RELOAD_CHANNEL = 'mere-app';
const OTHER_TABS_TIMEOUT_MS = 15_000;
/** Identifies this tab because BroadcastChannel also delivers to other instances in the same tab. */
const TAB_ID = Math.random().toString(36).slice(2);

let releaseSharedLock: (() => void) | undefined;

export class OtherTabsOpenError extends Error {
  constructor() {
    super('another Mere tab did not close or reload in time');
    this.name = 'OtherTabsOpenError';
  }
}

export function acquireSharedTabLock(): Promise<void> {
  if (releaseSharedLock) return Promise.resolve();
  return new Promise((granted) => {
    navigator.locks.request(TAB_LOCK, { mode: 'shared' }, () => {
      granted();
      return new Promise<void>((release) => (releaseSharedLock = release));
    });
  });
}

export function listenForReload(): void {
  if (typeof BroadcastChannel === 'undefined') return;
  new BroadcastChannel(RELOAD_CHANNEL).onmessage = (event) => {
    if (event.data?.from !== TAB_ID) window.location.reload();
  };
}

export async function withExclusiveTabLock<T>(
  operation: () => Promise<T>,
  timeoutMs = OTHER_TABS_TIMEOUT_MS,
): Promise<T> {
  const channel = new BroadcastChannel(RELOAD_CHANNEL);
  channel.postMessage({ from: TAB_ID });
  channel.close();
  const lockRequest = navigator.locks.request(
    TAB_LOCK,
    { mode: 'exclusive', signal: AbortSignal.timeout(timeoutMs) },
    operation,
  );
  // Request exclusive lock before releasing shared so no other tab slips in.
  releaseSharedLock?.();
  releaseSharedLock = undefined;
  try {
    return (await lockRequest) as T;
  } catch (e) {
    const name = (e as Error)?.name;
    if (name === 'TimeoutError' || name === 'AbortError') {
      throw new OtherTabsOpenError();
    }
    throw e;
  } finally {
    void acquireSharedTabLock();
  }
}
