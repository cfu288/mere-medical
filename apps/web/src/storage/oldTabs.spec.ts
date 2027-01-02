import { oldTabsMayBeOpen, TAB_MESSAGE, waitForNoOldTabs } from './oldTabs';

type Reply = number | 'no answer';

function installServiceWorker(replies: Reply[]) {
  const page = new EventTarget();
  const controller = {
    postMessage: () => {
      const count = replies.shift() ?? 'no answer';
      if (count === 'no answer') {
        return;
      }
      page.dispatchEvent(
        new MessageEvent('message', {
          data: { type: TAB_MESSAGE.oldTabCount, count },
        }),
      );
    },
  };
  const registration = { update: async () => undefined };
  Object.defineProperty(navigator, 'serviceWorker', {
    configurable: true,
    value: Object.assign(page, {
      controller,
      getRegistration: async () => registration,
    }),
  });
}

describe('old tabs', () => {
  beforeEach(() => jest.useFakeTimers());

  afterEach(() => {
    jest.useRealTimers();
    Reflect.deleteProperty(navigator, 'serviceWorker');
  });

  it.each<[Reply, boolean]>([
    [0, false],
    [1, true],
    ['no answer', true],
  ])(
    'if the service worker replies %s, then oldTabsMayBeOpen returns %s',
    async (reply, expected) => {
      installServiceWorker([reply]);

      const result = oldTabsMayBeOpen();
      await jest.runAllTimersAsync();

      expect(await result).toBe(expected);
    },
  );

  it('if old tabs are open and close one by one, then waitForNoOldTabs reports each count until zero', async () => {
    installServiceWorker([2, 1, 0]);
    const counts: number[] = [];

    const waiting = waitForNoOldTabs((count) => counts.push(count));
    await jest.runAllTimersAsync();
    await waiting;

    expect(counts).toEqual([2, 1, 0]);
  });

  it('if the service worker never answers, then waitForNoOldTabs stops waiting without reporting a count', async () => {
    installServiceWorker([]);
    const onCount = jest.fn();

    const waiting = waitForNoOldTabs(onCount);
    await jest.runAllTimersAsync();
    await waiting;

    expect(onCount).not.toHaveBeenCalled();
  });
});
