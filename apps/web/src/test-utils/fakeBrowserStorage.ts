/* eslint-disable @typescript-eslint/no-explicit-any */
// Tests in jsdom lack IndexedDB, Web Locks, and BroadcastChannel APIs.
// This module installs stand-ins so storage code can run in Jest.

import { Dexie } from 'dexie';
import { IDBFactory } from 'fake-indexeddb';
import 'fake-indexeddb/auto';
import {
  BroadcastChannel as NodeBroadcastChannel,
  locks,
} from 'worker_threads';

export function installFakeBrowserStorage() {
  // Isolate lock names per setup: Node's locks are shared by all test files in
  // one worker, and an unclosed tab's shared lock blocks later exclusive locks.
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
