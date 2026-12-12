import { LEGACY_DATABASE_NAME } from './legacy/names';

/**
 * Tabs still running the previous release keep writing to the pre-upgrade
 * data, so it must not be copied while one is open.
 *
 * The service worker of this release counts the window tabs that never said
 * hello with this build id (BUILD_ID here and in service-worker.ts must
 * match). The copy waits until there are none, and the page asks the user to
 * close them: this release cannot make a previous one save or stop.
 *
 * As a second guard, the previous release (RxDB 13) announces every write on
 * a BroadcastChannel. A write seen after a copy started cancels that copy.
 */
export const BUILD_ID = 'storage-2';

export class OldTabsOpenError extends Error {
  constructor() {
    super(
      'a Mere tab on the previous version changed records during the update',
    );
    this.name = 'OldTabsOpenError';
  }
}

const legacyWrites: number[] = [];

/** Starts listening for writes from previous-release tabs, and tells the service worker this tab's build. */
export function watchOldTabs(): void {
  if (typeof BroadcastChannel !== 'undefined') {
    // broadcast-channel's native method wraps each message as { type, data }.
    new BroadcastChannel(`RxDB:${LEGACY_DATABASE_NAME}`).onmessage = (
      event,
    ) => {
      const data = event.data?.data;
      const isWrite =
        data?.eventBulk?.events?.length > 0 || data?.operation === 'bulkWrite';
      if (event.data?.type === 'message' && isWrite)
        legacyWrites.push(Date.now());
    };
  }
  if (typeof navigator !== 'undefined' && navigator.serviceWorker) {
    navigator.serviceWorker.ready.then(sayHello).catch(() => undefined);
    navigator.serviceWorker.addEventListener('controllerchange', sayHello);
    // A restarted service worker has forgotten who said hello, and asks again before it counts.
    navigator.serviceWorker.addEventListener('message', (event) => {
      // Answer the worker that asked: a hard-reloaded tab has no controller to post to.
      if (event.data?.type === 'WHO_IS_CURRENT') {
        (event.source as ServiceWorker | null)?.postMessage({
          type: 'HELLO',
          build: BUILD_ID,
        });
      }
    });
  }
}

export const legacyWritesSince = (time: number) =>
  legacyWrites.some((w) => w >= time);

function sayHello() {
  navigator.serviceWorker?.controller?.postMessage({
    type: 'HELLO',
    build: BUILD_ID,
  });
}

function countOldTabs(): Promise<number | null> {
  const worker = navigator.serviceWorker?.controller;
  if (!worker) return Promise.resolve(null);
  return new Promise((resolve) => {
    const onMessage = (event: MessageEvent) => {
      if (event.data?.type !== 'OLD_TABS') return;
      navigator.serviceWorker.removeEventListener('message', onMessage);
      resolve(event.data.count);
    };
    navigator.serviceWorker.addEventListener('message', onMessage);
    worker.postMessage({ type: 'COUNT_OLD_TABS', build: BUILD_ID });
    // The previous release's service worker does not answer; this release's takes over shortly.
    setTimeout(() => resolve(null), 2000);
  });
}

/** False only when it is known that no tab runs the previous release. */
export async function oldTabsMayBeOpen(): Promise<boolean> {
  if (!('serviceWorker' in navigator)) return false;
  if (!(await navigator.serviceWorker.getRegistration())) return false;
  sayHello();
  return (await countOldTabs()) !== 0;
}

/** Resolves once no tab runs the previous release, reporting the count while it waits. */
export async function waitForNoOldTabs(
  onCount: (count: number) => void,
): Promise<void> {
  // Without a registration no previous release can be cached for this origin.
  if (!('serviceWorker' in navigator)) return;
  const registration = await navigator.serviceWorker.getRegistration();
  if (!registration) return;
  registration.update().catch(() => undefined);
  let unanswered = 0;
  for (;;) {
    sayHello();
    const count = await countOldTabs();
    if (count !== null) onCount(count);
    if (count === 0) return;
    // No worker controls this page (a hard reload, for example), so old tabs cannot be counted.
    // Go on: the copy is still cancelled if the pre-upgrade data changes under it.
    if (count === null && ++unanswered >= 8) return;
    await new Promise((resolve) => setTimeout(resolve, 1000));
  }
}
