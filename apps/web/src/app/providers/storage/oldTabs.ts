// Detects open tabs still running the previous Mere release, because they could
// change old records while those are being copied or deleted. Current tabs
// identify themselves to the service worker, which counts the tabs that did
// not; writes by old tabs are also noticed on RxDB's broadcast channel.
import { LEGACY_DATABASE_NAME } from './legacy/names';

// Must match BUILD_ID in service-worker.ts.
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
    // Give up if uncontrolled (e.g., hard reload); BroadcastChannel and fingerprint still guard the copy.
    if (count === null && ++unanswered >= 8) return;
    await new Promise((resolve) => setTimeout(resolve, 1000));
  }
}
