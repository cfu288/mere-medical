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
 * Opens a browser database, or returns undefined if it does not exist. A
 * normal open would create a missing database.
 */
export function openExistingIdb(
  name: string,
): Promise<IDBDatabase | undefined> {
  return new Promise((resolve, reject) => {
    let isMissing = false;
    const req = indexedDB.open(name);
    req.onupgradeneeded = () => {
      isMissing = true;
      // Aborting the first upgrade stops the browser from creating the database.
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

export async function idbExists(name: string): Promise<boolean> {
  // Firefox before version 126 has no indexedDB.databases().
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

/**
 * Lists the names of the browser's databases, or returns undefined when the
 * browser cannot list them (Firefox before version 126 has no such function).
 * Callers must handle undefined with another way to find the database.
 */
export async function listIdbNames(): Promise<string[] | undefined> {
  if (typeof indexedDB.databases !== 'function') {
    return undefined;
  }
  try {
    const databases = await indexedDB.databases();
    return databases.flatMap(({ name }) => (name ? [name] : []));
  } catch {
    return undefined;
  }
}
