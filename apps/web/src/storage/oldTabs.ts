// Detects open tabs still running the RxDB 13 release of Mere.
// Those tabs could change old records while the update copies or deletes them.

import { STORAGE_VERSION, TAB_MESSAGE } from './oldTabMessages';

const COUNT_TIMEOUT_MS = 2000;
const COUNT_RETRY_MS = 1000;
const MAX_UNANSWERED_COUNTS = 8;

/**
 * Thrown when a tab running the RxDB 13 release changed records during the
 * copy. The copy may lack those changes, so the update discards it and copies
 * again on the next start.
 */
export class OldTabChangedRecordsError extends Error {
  constructor() {
    super(
      'a Mere tab on the previous version changed records during the update',
    );
    this.name = 'OldTabChangedRecordsError';
  }
}

/**
 * Tells the service worker that this tab runs the current release so it is not
 * counted as an old tab. Call this once when the app loads.
 */
export function announceCurrentTab(): void {
  if (typeof navigator !== 'undefined' && navigator.serviceWorker) {
    navigator.serviceWorker.ready
      .then(announceToServiceWorker)
      .catch(() => undefined);
    navigator.serviceWorker.addEventListener(
      'controllerchange',
      announceToServiceWorker,
    );
    navigator.serviceWorker.addEventListener('message', (event) => {
      if (event.data?.type === TAB_MESSAGE.askRelease) {
        // Reply to event.source because a hard-reloaded tab has no
        // navigator.serviceWorker.controller.
        (event.source as ServiceWorker | null)?.postMessage({
          type: TAB_MESSAGE.runningThisRelease,
          storageVersion: STORAGE_VERSION,
        });
      }
    });
  }
}

function announceToServiceWorker() {
  navigator.serviceWorker?.controller?.postMessage({
    type: TAB_MESSAGE.runningThisRelease,
    storageVersion: STORAGE_VERSION,
  });
}

function countOldTabs(): Promise<number | null> {
  const controller = navigator.serviceWorker?.controller;
  if (!controller) {
    return Promise.resolve(null);
  }
  return new Promise((resolve) => {
    const onMessage = (event: MessageEvent) => {
      if (event.data?.type !== TAB_MESSAGE.oldTabCount) {
        return;
      }
      navigator.serviceWorker.removeEventListener('message', onMessage);
      resolve(event.data.count);
    };
    navigator.serviceWorker.addEventListener('message', onMessage);
    controller.postMessage({
      type: TAB_MESSAGE.countOldTabs,
      storageVersion: STORAGE_VERSION,
    });
    // The RxDB 13 service worker ignores this message. Resolve with null after
    // COUNT_TIMEOUT_MS so this call does not hang.
    setTimeout(() => resolve(null), COUNT_TIMEOUT_MS);
  });
}

/**
 * Checks for tabs running the RxDB 13 release before Mere deletes old records,
 * because such a tab may still be using them. Returns true if the service
 * worker does not answer, so Mere keeps the records when it cannot tell.
 * Returns false if there is no service worker to ask.
 */
export async function oldTabsMayBeOpen(): Promise<boolean> {
  if (!('serviceWorker' in navigator)) {
    return false;
  }
  if (!(await navigator.serviceWorker.getRegistration())) {
    return false;
  }
  return (await countOldTabs()) !== 0;
}

/**
 * Waits for the user to close tabs running the RxDB 13 release so they do not
 * change records during the copy. It returns early if the service worker does
 * not answer, so verify afterwards that old records did not change.
 */
export async function waitForNoOldTabs(
  onCount: (count: number) => void,
): Promise<void> {
  if (!('serviceWorker' in navigator)) {
    return;
  }
  const registration = await navigator.serviceWorker.getRegistration();
  if (!registration) {
    return;
  }
  registration.update().catch(() => undefined);
  let unanswered = 0;
  for (;;) {
    const count = await countOldTabs();
    if (count !== null) {
      onCount(count);
    }
    if (count === 0) {
      return;
    }
    // Stop waiting after a hard reload because no service worker controls
    // this tab, so no count arrives. Continuing is safe because the update
    // compares the copy with the old records afterwards and discards it if
    // they changed.
    if (count === null && ++unanswered >= MAX_UNANSWERED_COUNTS) {
      return;
    }
    await new Promise((resolve) => setTimeout(resolve, COUNT_RETRY_MS));
  }
}
