/// <reference lib="webworker" />
/* eslint-disable no-restricted-globals */
// <reference lib="webworker" />
import { precacheAndRoute, cleanupOutdatedCaches } from 'workbox-precaching';
import { clientsClaim, setCacheNameDetails } from 'workbox-core';
import { pageCache, imageCache, staticResourceCache } from 'workbox-recipes';
import { TAB_MESSAGE } from './storage/oldTabs';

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

const TAB_REPLY_WAIT_MS = 300;
const tabIdsOnThisRelease = new Set<string>();
const worker = self as unknown as ServiceWorkerGlobalScope;
// Tracks tabs on this release and counts open tabs on the previous release for
// `storage/oldTabs.ts`. `copyRxDb13Records.ts` waits for zero before copying
// RxDB 13 records so edits in old tabs are not missed. It also checks that no
// old tabs may be open before deleting the RxDB 13 database. Old tabs do not
// recognize these messages and never reply.
worker.addEventListener('message', (event) => {
  const source = event.source as Client | null;
  if (!source) {
    return;
  }
  if (event.data?.type === TAB_MESSAGE.runningThisRelease) {
    tabIdsOnThisRelease.add(source.id);
  }
  if (event.data?.type === TAB_MESSAGE.countOldTabs) {
    event.waitUntil(
      (async () => {
        const tabs = await worker.clients.matchAll({
          type: 'window',
          includeUncontrolled: true,
        });
        // The browser can restart the service worker and wipe tabIdsOnThisRelease.
        for (const tab of tabs) {
          tab.postMessage({ type: TAB_MESSAGE.askRelease });
        }
        await new Promise((resolve) => setTimeout(resolve, TAB_REPLY_WAIT_MS));
        source.postMessage({
          type: TAB_MESSAGE.oldTabCount,
          count: tabs.filter(
            (tab) => tab.id !== source.id && !tabIdsOnThisRelease.has(tab.id),
          ).length,
        });
      })(),
    );
  }
});

console.log('Service worker ready');
