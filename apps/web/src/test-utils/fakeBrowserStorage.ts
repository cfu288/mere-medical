/* eslint-disable @typescript-eslint/no-explicit-any */

import { Dexie } from 'dexie';
import { IDBFactory } from 'fake-indexeddb';
import 'fake-indexeddb/auto';
import {
  BroadcastChannel as NodeBroadcastChannel,
  locks,
} from 'worker_threads';

export function installFakeBrowserStorage() {
  // Isolate lock names per setup since Node's locks are shared across test files.
  const lockPrefix = `${Math.random()}:`;
  globalThis.indexedDB = new IDBFactory();
  // Dexie keeps the factory it saw when it was loaded.
  Dexie.dependencies.indexedDB = globalThis.indexedDB;
  Object.defineProperty(navigator, 'locks', {
    configurable: true,
    value: {
      request: (name: string, ...rest: [any, any?]) =>
        locks.request(lockPrefix + name, ...rest),
    },
  });
  if (typeof globalThis.BroadcastChannel === 'undefined') {
    globalThis.BroadcastChannel = NodeBroadcastChannel as any;
  }
}
