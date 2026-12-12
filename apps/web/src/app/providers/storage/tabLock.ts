/**
 * The app's one cross-tab lock.
 *
 * Every tab holds it shared for as long as it runs. An operation that
 * replaces or deletes a whole database needs every other tab to stand
 * still: it asks the others to reload and takes the lock exclusively. Web
 * Locks are granted in request order, so the reloaded tabs queue behind the
 * operation and start again once it is done, on whatever it left.
 */
const LOCK = 'mere-db';
const CHANNEL = 'mere-app';
// A BroadcastChannel also delivers to other channel objects in the same tab.
const THIS_TAB = Math.random().toString(36).slice(2);

let releaseShared: (() => void) | undefined;

export class OtherTabsOpenError extends Error {
  constructor() {
    super('another Mere tab did not close or reload in time');
    this.name = 'OtherTabsOpenError';
  }
}

/** Resolves once this tab holds the lock shared; an operation in another tab finishes first. */
export function holdShared(): Promise<void> {
  if (releaseShared) return Promise.resolve();
  return new Promise((granted) => {
    navigator.locks.request(LOCK, { mode: 'shared' }, () => {
      granted();
      return new Promise<void>((release) => (releaseShared = release));
    });
  });
}

/** Reloads this tab when another tab starts a stand-still operation. */
export function listenForReload(): void {
  if (typeof BroadcastChannel === 'undefined') return;
  new BroadcastChannel(CHANNEL).onmessage = (event) => {
    if (event.data?.from !== THIS_TAB) window.location.reload();
  };
}

/**
 * Runs `fn` while no other Mere tab runs. Fails without running it when a
 * tab does not let go in time (for example one the browser has frozen).
 */
export async function withExclusive<T>(
  fn: () => Promise<T>,
  timeoutMs = 15000,
): Promise<T> {
  const channel = new BroadcastChannel(CHANNEL);
  channel.postMessage({ from: THIS_TAB });
  channel.close();
  const run = navigator.locks.request(
    LOCK,
    { mode: 'exclusive', signal: AbortSignal.timeout(timeoutMs) },
    fn,
  );
  // Queue first, then give up this tab's own shared hold.
  releaseShared?.();
  releaseShared = undefined;
  try {
    return (await run) as T;
  } catch (e) {
    const name = (e as Error)?.name;
    if (name === 'TimeoutError' || name === 'AbortError') {
      throw new OtherTabsOpenError();
    }
    throw e;
  } finally {
    void holdShared();
  }
}
