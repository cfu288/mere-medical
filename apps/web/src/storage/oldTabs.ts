/**
 * Detects browser tabs still running the previous release of Mere by messaging
 * the service worker. Startup calls `announceCurrentTab` so the service worker
 * knows this tab is current. Storage code calls `waitForNoOldTabs` before
 * copying RxDB 13 records and `oldTabsMayBeOpen` before deleting them.
 */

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
 * Tells the service worker that this tab runs the current release and answers
 * release checks from it. Call this once when the app starts so other tabs do
 * not count this tab as an old tab. It does nothing if the browser does not
 * support service workers.
 */
export function announceCurrentTab(): void {
  if (navigator.serviceWorker) {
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
 * Checks whether any browser tab may still be running the previous release. A
 * missing controller or an unanswered check counts as a possible old tab.
 *
 * @returns Resolves to `false` if service workers are unsupported, none is
 * registered, or the service worker reports zero old tabs. Resolves to `true`
 * otherwise.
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
 * Waits until the service worker reports zero tabs on the previous release. It
 * returns right away if service workers are unsupported or none is registered.
 * It also stops waiting after repeated unanswered checks, so callers must not
 * assume every old tab is closed when it resolves.
 *
 * @param onCount Called with each answered old tab count, including zero.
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
    // Give up if no service worker answers. `copyRxDb13Records` still checks
    // the fingerprint.
    if (count === null && ++unanswered >= MAX_UNANSWERED_COUNTS) {
      return;
    }
    await new Promise((resolve) => setTimeout(resolve, COUNT_RETRY_MS));
  }
}
