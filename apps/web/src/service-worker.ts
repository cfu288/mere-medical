/// <reference lib="webworker" />
/* eslint-disable no-restricted-globals */
// <reference lib="webworker" />
import { precacheAndRoute, cleanupOutdatedCaches } from 'workbox-precaching';
import { clientsClaim, setCacheNameDetails } from 'workbox-core';
import { pageCache, imageCache, staticResourceCache } from 'workbox-recipes';

// ServiceWorkerGlobalScope is a type from the workbox-precaching module
declare const self: Window & ServiceWorkerGlobalScope;

/**
 * Setting up pre-caching
 */
setCacheNameDetails({
  prefix: 'MereMedical',
  suffix: 'v1',
});

// Download and cache all the files webpack created
// https://developer.chrome.com/docs/workbox/precaching-with-workbox/#precaching-with-injectmanifest
cleanupOutdatedCaches();
/**
 * The `BroadcastUpdatePlugin` can't be used to broadcast information about `workbox-precaching`'s updates. `BroadcastUpdatePlugin` detects when a previously cached URL has been overwritten with new contents. `workbox-precaching` creates cache entries with URLs that uniquely correspond to the contents, so it will never overwrite existing cache entries.
 */
// addPlugins([new BroadcastUpdatePlugin()]);
precacheAndRoute(self.__WB_MANIFEST);

// Tells the Service Worker to skip the waiting state and become active.
self.skipWaiting();

// Will make the Service Worker control the all clients right away
// (even if they're controlling other tabs or windows). Without this,
// we could be seeing different versions in different tabs or windows.
clientsClaim();

/**
 * Setting up runtime caching - independent of the previous pre-cache step but uses it if it's available
 */
pageCache();
staticResourceCache();
imageCache();

/**
 * Tabs of this release say hello with its build id. A tab about to move
 * records to the new storage asks how many window tabs never did: those run
 * a previous release and still write to the old data. BUILD_ID must match
 * the one in app/providers/storage/oldTabs.ts.
 */
const BUILD_ID = 'storage-2';
const currentTabs = new Set<string>();
const worker = self as unknown as ServiceWorkerGlobalScope;
worker.addEventListener('message', (event) => {
  const source = event.source as Client | null;
  if (!source || event.data?.build !== BUILD_ID) return;
  if (event.data.type === 'HELLO') currentTabs.add(source.id);
  if (event.data.type === 'COUNT_OLD_TABS') {
    event.waitUntil(
      (async () => {
        const tabs = await worker.clients.matchAll({
          type: 'window',
          includeUncontrolled: true,
        });
        // This worker may have been restarted since current tabs said hello; let them say it again.
        for (const tab of tabs) tab.postMessage({ type: 'WHO_IS_CURRENT' });
        await new Promise((resolve) => setTimeout(resolve, 300));
        source.postMessage({
          type: 'OLD_TABS',
          count: tabs.filter(
            (tab) => tab.id !== source.id && !currentTabs.has(tab.id),
          ).length,
        });
      })(),
    );
  }
});

console.log('Service worker ready');
