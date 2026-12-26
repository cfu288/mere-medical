// Tabs hold a shared lock while running. An exclusive operation asks other tabs to
// reload and relies on the browser's Web Locks FIFO ordering so they wait until it finishes.
const LOCK = 'mere-db';
const CHANNEL = 'mere-app';
/** Identifies this tab because BroadcastChannel also delivers to other instances in the same tab. */
const THIS_TAB = Math.random().toString(36).slice(2);

let releaseShared: (() => void) | undefined;

export class OtherTabsOpenError extends Error {
  constructor() {
    super('another Mere tab did not close or reload in time');
    this.name = 'OtherTabsOpenError';
  }
}

export function holdShared(): Promise<void> {
  if (releaseShared) return Promise.resolve();
  return new Promise((granted) => {
    navigator.locks.request(LOCK, { mode: 'shared' }, () => {
      granted();
      return new Promise<void>((release) => (releaseShared = release));
    });
  });
}

export function listenForReload(): void {
  if (typeof BroadcastChannel === 'undefined') return;
  new BroadcastChannel(CHANNEL).onmessage = (event) => {
    if (event.data?.from !== THIS_TAB) window.location.reload();
  };
}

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
  // Request exclusive lock before releasing shared so no other tab slips in.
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
