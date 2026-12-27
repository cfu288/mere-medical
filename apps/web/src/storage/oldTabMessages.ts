/**
 * Names the storage format this version of Mere uses. Tabs that do not report
 * this value count as old tabs.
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
