/**
 * Writes any value as the saved storage state, including invalid ones
 * that the app would refuse to save.
 */
export function saveStorageState(state: unknown): Promise<void> {
  return new Promise((resolve, reject) => {
    const open = indexedDB.open('mere_app_state', 1);
    open.onupgradeneeded = () => open.result.createObjectStore('state');
    open.onerror = () => reject(open.error);
    open.onsuccess = () => {
      const tx = open.result.transaction('state', 'readwrite');
      tx.objectStore('state').put(state, 'app');
      tx.oncomplete = () => {
        open.result.close();
        resolve();
      };
      tx.onerror = () => reject(tx.error);
    };
  });
}
