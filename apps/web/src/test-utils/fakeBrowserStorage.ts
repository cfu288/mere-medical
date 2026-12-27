/* eslint-disable @typescript-eslint/no-explicit-any */
// Provides browser storage stand-ins for Jest tests running in jsdom, which
// lacks APIs that Mere storage code needs to coordinate tabs on one device.
// Installs fresh IndexedDB and Web Locks, plus Node's BroadcastChannel.

import { Dexie } from 'dexie';
import { IDBFactory } from 'fake-indexeddb';
import 'fake-indexeddb/auto';
import { BroadcastChannel as NodeBroadcastChannel } from 'worker_threads';

type Waiter = { mode: 'shared' | 'exclusive'; run: () => void };

function fakeLocks() {
  const held = new Map<string, { mode: string; count: number }>();
  const queues = new Map<string, Waiter[]>();
  const pump = (name: string) => {
    const queue = queues.get(name) ?? [];
    while (queue.length) {
      const current = held.get(name);
      const next = queue[0];
      if (
        current &&
        (current.mode === 'exclusive' || next.mode === 'exclusive')
      )
        return;
      queue.shift();
      held.set(name, { mode: next.mode, count: (current?.count ?? 0) + 1 });
      next.run();
    }
  };
  return {
    request(name: string, a: any, b?: any) {
      const options = typeof a === 'function' ? {} : a;
      const callback = typeof a === 'function' ? a : b;
      return new Promise((resolve, reject) => {
        const waiter: Waiter = {
          mode: options.mode ?? 'exclusive',
          run: () =>
            Promise.resolve()
              .then(() => callback({ name, mode: waiter.mode }))
              .then(resolve, reject)
              .finally(() => {
                const current = held.get(name)!;
                if (current.count === 1) held.delete(name);
                else current.count--;
                pump(name);
              }),
        };
        options.signal?.addEventListener('abort', () => {
          const queue = queues.get(name) ?? [];
          const index = queue.indexOf(waiter);
          if (index < 0) return;
          queue.splice(index, 1);
          reject(options.signal.reason);
        });
        queues.set(name, [...(queues.get(name) ?? []), waiter]);
        pump(name);
      });
    },
  };
}

export function installFakeBrowserStorage() {
  globalThis.indexedDB = new IDBFactory();
  // Dexie keeps the factory it saw when it was loaded.
  Dexie.dependencies.indexedDB = globalThis.indexedDB;
  Object.defineProperty(navigator, 'locks', {
    configurable: true,
    value: fakeLocks(),
  });
  if (typeof globalThis.BroadcastChannel === 'undefined') {
    globalThis.BroadcastChannel = NodeBroadcastChannel as any;
  }
}
