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
 * `indexedDB.open` creates missing databases; this returns `undefined` instead.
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
  const idb = await openExistingIdb(name);
  idb?.close();
  return idb !== undefined;
}

/**
 * Deletes `name` without checking its contents; waits while another connection
 * stays open unless that connection closes itself on `versionchange`.
 */
export function deleteIdb(name: string): Promise<void> {
  return new Promise((resolve, reject) => {
    const req = indexedDB.deleteDatabase(name);
    req.onsuccess = () => resolve();
    req.onerror = () => reject(req.error);
  });
}

/**
 * Returns `undefined` in browsers without `indexedDB.databases()`
 * (Firefox < 126) or when calling it fails.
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
