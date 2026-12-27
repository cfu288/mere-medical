// Seeds IndexedDB with any saved app state so tests can start from states
// Mere would refuse to write itself, such as an unknown phase. It writes
// directly to the database without going through the reducer.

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
