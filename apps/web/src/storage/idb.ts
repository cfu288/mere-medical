export function awaitRequest<T>(idbRequest: IDBRequest<T>): Promise<T> {
  return new Promise((resolve, reject) => {
    idbRequest.onsuccess = () => resolve(idbRequest.result);
    idbRequest.onerror = () => reject(idbRequest.error);
  });
}

export function awaitTransaction(tx: IDBTransaction): Promise<void> {
  return new Promise((resolve, reject) => {
    tx.oncomplete = () => resolve();
    // The browser leaves tx.error null after an explicit tx.abort().
    tx.onerror = () => reject(tx.error ?? new Error('transaction failed'));
    tx.onabort = () => reject(tx.error ?? new Error('transaction aborted'));
  });
}

/**
 * Checks whether an IndexedDB database exists without creating it.
 * Firefox < 126 lacks `indexedDB.databases()`; aborting the initial versionchange
 * leaves no database in the browser.
 */
export function idbExists(name: string): Promise<boolean> {
  return new Promise((resolve, reject) => {
    let isMissing = false;
    const req = indexedDB.open(name);
    req.onupgradeneeded = (event) => {
      if (event.oldVersion === 0) {
        isMissing = true;
        req.transaction?.abort();
      }
    };
    req.onsuccess = () => {
      req.result.close();
      resolve(true);
    };
    req.onerror = (event) => {
      if (isMissing) {
        event.preventDefault();
        resolve(false);
      } else {
        reject(req.error);
      }
    };
  });
}

export function openExistingIdb(name: string): Promise<IDBDatabase> {
  return new Promise((resolve, reject) => {
    const req = indexedDB.open(name);
    req.onupgradeneeded = () => {
      req.transaction?.abort();
      reject(new Error(`refusing to create ${name}`));
    };
    req.onsuccess = () => resolve(req.result);
    req.onerror = (event) => {
      event.preventDefault();
      reject(req.error ?? new Error(`cannot open ${name}`));
    };
  });
}

export function deleteIdb(name: string): Promise<void> {
  return new Promise((resolve, reject) => {
    const req = indexedDB.deleteDatabase(name);
    req.onsuccess = () => resolve();
    req.onerror = () => reject(req.error);
  });
}
