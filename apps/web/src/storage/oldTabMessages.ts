/**
 * Identifies this Mere release, so the service worker can count tabs that
 * still run an older one.
 */
export const STORAGE_VERSION = 'storage-2';

/**
 * Names the messages that Mere tabs and the service worker send each other to
 * find tabs still running an older release.
 */
export const TAB_MESSAGE = {
  runningThisRelease: 'RUNNING_THIS_RELEASE',
  askRelease: 'ASK_RELEASE',
  countOldTabs: 'COUNT_OLD_TABS',
  oldTabCount: 'OLD_TAB_COUNT',
} as const;
