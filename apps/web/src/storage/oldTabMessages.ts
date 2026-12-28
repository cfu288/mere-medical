/** Identifies tabs running this release during the old-tab check before storage migration. */
export const STORAGE_VERSION = 'storage-2';

export const TAB_MESSAGE = {
  runningThisRelease: 'RUNNING_THIS_RELEASE',
  askRelease: 'ASK_RELEASE',
  countOldTabs: 'COUNT_OLD_TABS',
  oldTabCount: 'OLD_TAB_COUNT',
} as const;
