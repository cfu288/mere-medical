import { installFakeBrowserStorage } from '../test-utils/fakeBrowserStorage';
import { OtherTabsOpenError, withExclusiveTabLock } from './tabLock';

describe('withExclusiveTabLock', () => {
  beforeEach(() => {
    installFakeBrowserStorage();
    AbortSignal.timeout = (ms) => {
      const controller = new AbortController();
      setTimeout(() => controller.abort(), ms);
      return controller.signal;
    };
  });

  it('if another tab keeps its lock past the timeout, then OtherTabsOpenError is thrown and the operation does not run', async () => {
    const operation = jest.fn();
    let closeOtherTab: () => void = () => undefined;
    void navigator.locks.request(
      'mere-db',
      { mode: 'shared' },
      () => new Promise<void>((resolve) => (closeOtherTab = resolve)),
    );

    await expect(withExclusiveTabLock(operation, 20)).rejects.toBeInstanceOf(
      OtherTabsOpenError,
    );

    expect(operation).not.toHaveBeenCalled();
    closeOtherTab();
  });

  it('if the operation itself is aborted, then its own error is thrown', async () => {
    const aborted = new DOMException('transaction aborted', 'AbortError');

    await expect(
      withExclusiveTabLock(() => Promise.reject(aborted)),
    ).rejects.toBe(aborted);
  });

  it('if a tab already holds the shared lock, then that tab can still take the exclusive lock', async () => {
    jest.resetModules();
    const newTab = await import('./tabLock');
    await newTab.acquireSharedTabLock();

    await expect(
      newTab.withExclusiveTabLock(async () => 'changed', 20),
    ).resolves.toBe('changed');
  });
});
