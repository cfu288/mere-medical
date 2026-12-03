export function request<T>(r: IDBRequest<T>): Promise<T> {
  return new Promise((resolve, reject) => {
    r.onsuccess = () => resolve(r.result);
    r.onerror = () => reject(r.error);
  });
}

export function committed(tx: IDBTransaction): Promise<void> {
  return new Promise((resolve, reject) => {
    tx.oncomplete = () => resolve();
    // An explicit abort fires with tx.error === null; callers must still see an Error.
    tx.onerror = () => reject(tx.error ?? new Error('transaction failed'));
    tx.onabort = () => reject(tx.error ?? new Error('transaction aborted'));
  });
}

/**
 * Tells if an IndexedDB database exists, without creating or upgrading it.
 * indexedDB.databases() is missing in Firefox < 126, so open it and abort a
 * creation instead. Aborting the first versionchange deletes the new database.
 */
export function idbExists(name: string): Promise<boolean> {
  return new Promise((resolve, reject) => {
    let created = false;
    const req = indexedDB.open(name);
    req.onupgradeneeded = (event) => {
      if (event.oldVersion === 0) {
        created = true;
        req.transaction?.abort();
      }
    };
    req.onsuccess = () => {
      req.result.close();
      resolve(true);
    };
    req.onerror = (event) => {
      if (created) {
        event.preventDefault();
        resolve(false);
      } else {
        reject(req.error);
      }
    };
  });
}

/** Opens an existing database read-only in spirit: never creates or upgrades it. */
export function openExisting(name: string): Promise<IDBDatabase> {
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

/** Deletes a database. A delete blocked by an open connection stays queued and resolves when it runs. */
export function deleteIdb(name: string): Promise<void> {
  return new Promise((resolve, reject) => {
    const req = indexedDB.deleteDatabase(name);
    req.onsuccess = () => resolve();
    req.onerror = () => reject(req.error);
  });
}
