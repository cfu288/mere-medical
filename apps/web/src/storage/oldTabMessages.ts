/**
 * Lets Mere tell current tabs from tabs still running an older release, which
 * could change old records during the update. Tabs that do not report this
 * value count as old.
 */
export const STORAGE_VERSION = 'storage-2';

/**
 * Tabs and the service worker send each other these messages to find tabs
 * running an older release, because those tabs could change old records during
 * the update.
 */
export const TAB_MESSAGE = {
  runningThisRelease: 'RUNNING_THIS_RELEASE',
  askRelease: 'ASK_RELEASE',
  countOldTabs: 'COUNT_OLD_TABS',
  oldTabCount: 'OLD_TAB_COUNT',
} as const;
