// Detects open tabs still running the previous Mere release, because they could
// change old records while those are being copied or deleted. Current tabs
// identify themselves to the service worker, which counts the tabs that did not.

/** Identifies tabs running this Mere release; must match BUILD_ID in service-worker.ts. */
export const BUILD_ID = 'storage-2';

export class OldTabsOpenError extends Error {
  constructor() {
    super(
      'a Mere tab on the previous version changed records during the update',
    );
    this.name = 'OldTabsOpenError';
  }
}

export function watchOldTabs(): void {
  if (typeof navigator !== 'undefined' && navigator.serviceWorker) {
    navigator.serviceWorker.ready.then(sayHello).catch(() => undefined);
    navigator.serviceWorker.addEventListener('controllerchange', sayHello);
    navigator.serviceWorker.addEventListener('message', (event) => {
      // Reply to event.source; hard-reloaded tabs have no navigator.serviceWorker.controller.
      if (event.data?.type === 'WHO_IS_CURRENT') {
        (event.source as ServiceWorker | null)?.postMessage({
          type: 'HELLO',
          build: BUILD_ID,
        });
      }
    });
  }
}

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
    // Previous release's service worker ignores COUNT_OLD_TABS; timeout until ours takes over.
    setTimeout(() => resolve(null), 2000);
  });
}

export async function oldTabsMayBeOpen(): Promise<boolean> {
  if (!('serviceWorker' in navigator)) return false;
  if (!(await navigator.serviceWorker.getRegistration())) return false;
  sayHello();
  return (await countOldTabs()) !== 0;
}

export async function waitForNoOldTabs(
  onCount: (count: number) => void,
): Promise<void> {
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
    // Stop waiting if no service worker controls this tab (for example, after a
    // hard reload). This is safe because Mere compares the old database before
    // and after the copy.
    if (count === null && ++unanswered >= 8) return;
    await new Promise((resolve) => setTimeout(resolve, 1000));
  }
}
