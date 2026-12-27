export function awaitRequest<T>(idbRequest: IDBRequest<T>): Promise<T> {
  return new Promise((resolve, reject) => {
    idbRequest.onsuccess = () => resolve(idbRequest.result);
    idbRequest.onerror = () => reject(idbRequest.error);
  });
}

export function awaitTransaction(tx: IDBTransaction): Promise<void> {
  return new Promise((resolve, reject) => {
    tx.oncomplete = () => resolve();
    tx.onerror = () => reject(tx.error ?? new Error('transaction failed'));
    // The browser leaves tx.error null after an explicit tx.abort().
    tx.onabort = () => reject(tx.error ?? new Error('transaction aborted'));
  });
}

/**
 * Opens an IndexedDB database, or returns undefined if it does not exist.
 * Aborting the first upgrade stops the browser from creating it.
 */
export function openExistingIdb(
  name: string,
): Promise<IDBDatabase | undefined> {
  return new Promise((resolve, reject) => {
    let isMissing = false;
    const req = indexedDB.open(name);
    req.onupgradeneeded = () => {
      isMissing = true;
      req.transaction?.abort();
    };
    req.onsuccess = () => resolve(req.result);
    req.onerror = (event) => {
      if (isMissing) {
        event.preventDefault();
        resolve(undefined);
      } else {
        reject(req.error);
      }
    };
  });
}

/** Works in Firefox before 126, which lacks `indexedDB.databases()`. */
export async function idbExists(name: string): Promise<boolean> {
  const idb = await openExistingIdb(name);
  idb?.close();
  return idb !== undefined;
}

export function deleteIdb(name: string): Promise<void> {
  return new Promise((resolve, reject) => {
    const req = indexedDB.deleteDatabase(name);
    req.onsuccess = () => resolve();
    req.onerror = () => reject(req.error);
  });
}
