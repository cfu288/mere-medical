/**
 * Bump on any release with a new storage format or migration. If forgotten,
 * old tabs look current and migration can run while they are open.
 */
export const STORAGE_VERSION = 'storage-2';

export const TAB_MESSAGE = {
  runningThisRelease: 'RUNNING_THIS_RELEASE',
  askRelease: 'ASK_RELEASE',
  countOldTabs: 'COUNT_OLD_TABS',
  oldTabCount: 'OLD_TAB_COUNT',
} as const;
