/**
 * Identifies the current Mere release so the service worker can count tabs
 * running an older release.
 */
export const STORAGE_VERSION = 'storage-2';

/**
 * Mere tabs and the service worker exchange these messages to find tabs
 * running an older release.
 */
export const TAB_MESSAGE = {
  runningThisRelease: 'RUNNING_THIS_RELEASE',
  askRelease: 'ASK_RELEASE',
  countOldTabs: 'COUNT_OLD_TABS',
  oldTabCount: 'OLD_TAB_COUNT',
} as const;
