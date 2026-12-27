/* eslint-disable @typescript-eslint/no-explicit-any */
// Tests in jsdom lack IndexedDB, Web Locks, and BroadcastChannel APIs.
// This module installs stand-ins so storage code can run in Jest.

import { Dexie } from 'dexie';
import { IDBFactory } from 'fake-indexeddb';
import 'fake-indexeddb/auto';
import { BroadcastChannel as NodeBroadcastChannel } from 'worker_threads';

type Waiter = { mode: 'shared' | 'exclusive'; grant: () => void };

function createFakeLockManager() {
  const activeLocks = new Map<string, { mode: string; count: number }>();
  const queues = new Map<string, Waiter[]>();
  const grantNextLocks = (name: string) => {
    const queue = queues.get(name) ?? [];
    while (queue.length) {
      const current = activeLocks.get(name);
      const next = queue[0];
      if (
        current &&
        (current.mode === 'exclusive' || next.mode === 'exclusive')
      ) {
        return;
      }
      queue.shift();
      activeLocks.set(name, {
        mode: next.mode,
        count: (current?.count ?? 0) + 1,
      });
      next.grant();
    }
  };
  return {
    request(name: string, a: any, b?: any) {
      const options = typeof a === 'function' ? {} : a;
      const callback = typeof a === 'function' ? a : b;
      return new Promise((resolve, reject) => {
        const waiter: Waiter = {
          mode: options.mode ?? 'exclusive',
          grant: () =>
            Promise.resolve()
              .then(() => callback({ name, mode: waiter.mode }))
              .then(resolve, reject)
              .finally(() => {
                const current = activeLocks.get(name)!;
                if (current.count === 1) {
                  activeLocks.delete(name);
                } else {
                  current.count--;
                }
                grantNextLocks(name);
              }),
        };
        options.signal?.addEventListener('abort', () => {
          const queue = queues.get(name) ?? [];
          const index = queue.indexOf(waiter);
          if (index < 0) {
            return;
          }
          queue.splice(index, 1);
          reject(options.signal.reason);
        });
        queues.set(name, [...(queues.get(name) ?? []), waiter]);
        grantNextLocks(name);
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
    value: createFakeLockManager(),
  });
  if (typeof globalThis.BroadcastChannel === 'undefined') {
    globalThis.BroadcastChannel = NodeBroadcastChannel as any;
  }
}
