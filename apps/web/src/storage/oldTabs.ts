export const TAB_MESSAGE = {
  runningThisRelease: 'RUNNING_THIS_RELEASE',
  askRelease: 'ASK_RELEASE',
  countOldTabs: 'COUNT_OLD_TABS',
  oldTabCount: 'OLD_TAB_COUNT',
} as const;

const COUNT_TIMEOUT_MS = 2000;
const COUNT_RETRY_MS = 1000;
const MAX_UNANSWERED_COUNTS = 8;

export class OldTabChangedRecordsError extends Error {
  constructor() {
    super(
      'a Mere tab on the previous version changed records during the update',
    );
    this.name = 'OldTabChangedRecordsError';
  }
}

/**
 * Tells the service worker that this tab runs the current release so it is
 * not counted as a previous-release tab.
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
        // Hard-reloaded tabs have no navigator.serviceWorker.controller.
        (event.source as ServiceWorker | null)?.postMessage({
          type: TAB_MESSAGE.runningThisRelease,
        });
      }
    });
  }
}

function announceToServiceWorker() {
  navigator.serviceWorker?.controller?.postMessage({
    type: TAB_MESSAGE.runningThisRelease,
  });
}

function countOldTabs(): Promise<number | null> {
  const controller = navigator.serviceWorker?.controller;
  if (!controller) {
    return Promise.resolve(null);
  }
  return new Promise((resolve) => {
    const finish = (count: number | null) => {
      navigator.serviceWorker.removeEventListener('message', onMessage);
      resolve(count);
    };
    const onMessage = (event: MessageEvent) => {
      if (event.data?.type === TAB_MESSAGE.oldTabCount) {
        finish(event.data.count);
      }
    };
    navigator.serviceWorker.addEventListener('message', onMessage);
    controller.postMessage({ type: TAB_MESSAGE.countOldTabs });
    // The RxDB 13 service worker does not handle this message and never replies.
    setTimeout(() => finish(null), COUNT_TIMEOUT_MS);
  });
}

/**
 * Reports whether previous-release tabs may be open (`false` without a service
 * worker; `true` if it does not answer).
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
 * Polls the service worker until no previous-release tabs remain, or gives up
 * without a service worker or after `MAX_UNANSWERED_COUNTS` unanswered polls.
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
    // Stop waiting if no service worker answers; copyRxDb13Records
    // checks the old database's fingerprint for changes during the copy.
    if (count === null && ++unanswered >= MAX_UNANSWERED_COUNTS) {
      return;
    }
    await new Promise((resolve) => setTimeout(resolve, COUNT_RETRY_MS));
  }
}
