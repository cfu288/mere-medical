/**
 * Identifies this Mere release, so the service worker can count tabs that
 * still run an older one.
 */
export const BUILD_ID = 'storage-2';

/**
 * Names the messages that Mere tabs and the service worker send each other to
 * find tabs still running an older release.
 */
export const TAB_MESSAGE = {
  hello: 'HELLO',
  whoIsCurrent: 'WHO_IS_CURRENT',
  countOldTabs: 'COUNT_OLD_TABS',
  oldTabs: 'OLD_TABS',
} as const;
