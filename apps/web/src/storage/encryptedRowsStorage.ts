/* eslint-disable @typescript-eslint/no-explicit-any */
// RxDB cannot sort or filter encrypted values, so queries need decrypted
// records. This file lets RxDB query a decrypted copy in memory while storing
// only encrypted rows on disk. It also keeps that copy up to date with saves
// from other tabs.
import {
  categorizeBulkWriteRows,
  createRevision,
  getPrimaryFieldOfPrimaryKey,
  now,
  type BulkWriteRow,
  type RxStorage,
  type RxStorageInstance,
  type RxStorageInstanceCreationParams,
} from 'rxdb';
import {
  getRxStorageMemory,
  type RxStorageInstanceMemory,
} from 'rxdb/plugins/storage-memory';
import { RowStore, type RowDoc } from './rowStore';

const memory = getRxStorageMemory();
// This check finds a save when the tab that made it closed before it could
// notify the others.
const POLL_MS = 5000;

export const namespaceOf = (params: {
  collectionName: string;
  schema: { version: number };
}) => `${params.collectionName}@${params.schema.version}`;

// Compare save times as well as revisions because erasing a record and adding
// it again can produce the same revision as the original.
const isSameSave = (a: any, b: any) =>
  a?._rev === b._rev && a._meta.lwt === b._meta.lwt;

/**
 * Adds two controls that RxDB's storage does not have. Call `sync` before
 * copying the database, or the copy can miss saves from other tabs. Call `stop`
 * when closing it, or it keeps checking for saves in the background.
 */
export type EncryptedRowsStorage = RxStorage<any, any> & {
  stop: () => void;
  sync: () => Promise<void>;
};

type MemoryInstance = RxStorageInstanceMemory<any>;

// RxDB postpones applying the last write to its document map.
// ensurePersistence() applies it.
function currentDocuments(memoryInstance: MemoryInstance): Map<string, any> {
  memoryInstance.ensurePersistence();
  return memoryInstance.internals.documents as Map<string, any>;
}

/**
 * Lets RxDB search a decrypted copy in memory while only encrypted records are
 * on disk. Saves go to disk first, so a record never appears saved when it is
 * not. If a save reaches the disk but not memory, later saves fail until the
 * page reloads, because the two copies no longer match.
 */
export function getRxStorageEncryptedRows(
  store: RowStore,
): EncryptedRowsStorage {
  // RxDB memory storage shares global state by databaseName, so each session
  // needs its own suffix.
  const sessionId = Math.random().toString(36).slice(2, 10);
  const openInstances = new Map<string, MemoryInstance[]>();
  const loadedNamespaces = new Map<string, Promise<void>>();
  // Set when a change may have reached the disk but not memory. Later saves are
  // refused until the page reloads, because they would be checked against
  // out-of-date records.
  let writeFailure: Error | undefined;
  const writeLock = `mere-rows-write:${store.name}`;
  const channel = new BroadcastChannel(`mere-rows:${store.name}`);

  async function applyOtherTabsSaves() {
    const seqBefore = store.seq;
    try {
      await applySavedRows();
      if (store.seq > seqBefore) {
        await applyErasedRows(seqBefore);
      }
    } catch (e) {
      store.seq = seqBefore;
      throw e;
    }
  }

  async function applySavedRows() {
    const byNamespace = new Map<string, RowDoc[]>();
    for (const row of await store.readUnreadRows()) {
      (
        byNamespace.get(row.namespace) ??
        byNamespace.set(row.namespace, []).get(row.namespace)!
      ).push(row);
    }
    for (const [namespace, rows] of byNamespace) {
      const memoryInstance = openInstances.get(namespace)?.[0];
      if (!memoryInstance) {
        for (const row of rows) {
          store.addWaitingRecord(namespace, row.id, row.doc);
        }
        continue;
      }
      const documents = currentDocuments(memoryInstance);
      const writes = rows
        .filter(({ id, doc }) => !isSameSave(documents.get(id), doc))
        .map((row) => ({
          previous: documents.get(row.id),
          document: row.doc as any,
        }));
      if (!writes.length) {
        continue;
      }
      const result = await memoryInstance.bulkWrite(
        writes,
        'encrypted-rows-catch-up',
      );
      if (result.error.length) {
        throw new Error(
          `could not apply ${result.error.length} ${namespace} changes from another tab`,
        );
      }
    }
  }

  // Mark records erased by another tab as deleted so open screens drop them.
  // An erased row leaves nothing for applySavedRows() to read.
  async function applyErasedRows(since: number) {
    await store.dropErasedWaitingRecords(since);
    for (const [namespace, [memoryInstance]] of openInstances) {
      const documents = currentDocuments(memoryInstance);
      const erased = await store.erasedSince(since, namespace, [
        ...documents.keys(),
      ]);
      const writes = erased
        .map((id) => documents.get(id))
        .filter((previous) => !previous._deleted)
        .map((previous) => ({
          previous,
          document: {
            ...previous,
            _deleted: true,
            _meta: { ...previous._meta, lwt: now() },
            _rev: createRevision(sessionId, previous),
          },
        }));
      if (!writes.length) {
        continue;
      }
      const result = await memoryInstance.bulkWrite(
        writes,
        'encrypted-rows-erased',
      );
      if (result.error.length) {
        throw new Error(
          `could not apply ${result.error.length} ${namespace} deletions from another tab`,
        );
      }
    }
  }

  function withWriteLock<T>(fn: () => Promise<T>): Promise<T> {
    return navigator.locks.request(writeLock, async () => {
      if (writeFailure) {
        throw writeFailure;
      }
      await applyOtherTabsSaves();
      return fn();
    }) as Promise<T>;
  }

  async function blockSavesOnFailure<T>(fn: () => Promise<T>): Promise<T> {
    try {
      return await fn();
    } catch (e) {
      writeFailure ??=
        e instanceof Error
          ? e
          : new Error(`encrypted write failed: ${String(e)}`);
      throw writeFailure;
    }
  }

  const syncInBackground = () => {
    if (!store.closed) {
      void withWriteLock(async () => undefined).catch(() => undefined);
    }
  };
  const onVisible = () => {
    if (document.visibilityState === 'visible') {
      syncInBackground();
    }
  };
  channel.onmessage = syncInBackground;
  document.addEventListener('visibilitychange', onVisible);
  const poll = setInterval(async () => {
    if (store.closed || document.visibilityState !== 'visible') {
      return;
    }
    if ((await store.seqOnDisk().catch(() => store.seq)) > store.seq) {
      syncInBackground();
    }
  }, POLL_MS);

  function removeInstance(namespace: string, memoryInstance: MemoryInstance) {
    const remaining = (openInstances.get(namespace) ?? []).filter(
      (instance) => instance !== memoryInstance,
    );
    if (remaining.length) {
      openInstances.set(namespace, remaining);
    } else {
      openInstances.delete(namespace);
    }
  }

  function wrapMemoryInstance(
    memoryInstance: MemoryInstance,
    params: RxStorageInstanceCreationParams<any, any>,
  ) {
    const namespace = namespaceOf(params);
    const primaryPath = getPrimaryFieldOfPrimaryKey(
      params.schema.primaryKey,
    ) as string;
    let closing: Promise<void> | undefined;
    const instance: RxStorageInstance<any, any, any> = {
      databaseName: params.databaseName,
      collectionName: params.collectionName,
      schema: params.schema,
      options: params.options,
      internals: memoryInstance.internals,
      bulkWrite: (rows: BulkWriteRow<any>[], context: string) =>
        withWriteLock(async () => {
          if (
            rows.some(
              (row) => Object.keys(row.document._attachments ?? {}).length,
            )
          ) {
            throw new Error('the encrypted storage does not store attachments');
          }
          // Find writes that conflict with newer data before saving so rejected
          // writes never reach disk.
          const categorized = categorizeBulkWriteRows(
            memoryInstance as any,
            primaryPath as any,
            currentDocuments(memoryInstance),
            rows,
            context,
          );
          const acceptedWrites = [
            ...categorized.bulkInsertDocs,
            ...categorized.bulkUpdateDocs,
          ].map((row) => ({
            namespace,
            id: (row.document as any)[primaryPath],
            doc: row.document,
          }));
          await store.write(acceptedWrites);
          return blockSavesOnFailure(async () => {
            const result = await memoryInstance.bulkWrite(rows, context);
            if (result.error.length !== categorized.errors.length) {
              throw new Error('memory and disk disagree on conflicts');
            }
            if (acceptedWrites.length) {
              channel.postMessage(store.seq);
            }
            return result;
          });
        }),
      findDocumentsById: (ids, withDeleted) =>
        memoryInstance.findDocumentsById(ids, withDeleted),
      query: (q) => memoryInstance.query(q),
      count: (q) => memoryInstance.count(q),
      getAttachmentData: (docId, attachmentId, digest) =>
        memoryInstance.getAttachmentData(docId, attachmentId, digest),
      changeStream: () => memoryInstance.changeStream(),
      cleanup: (minimumDeletedTime) =>
        withWriteLock(async () => {
          const deletedBefore = now() - minimumDeletedTime;
          const ids = [...currentDocuments(memoryInstance)]
            .filter(([, doc]) => doc._deleted && doc._meta.lwt <= deletedBefore)
            .map(([id]) => id);
          if (!ids.length) {
            return true;
          }
          await store.erase(namespace, ids, { recordErasure: true });
          return blockSavesOnFailure(() =>
            memoryInstance.cleanup(minimumDeletedTime),
          );
        }),
      remove: async () => {
        await withWriteLock(() =>
          blockSavesOnFailure(async () => {
            const ids = [...currentDocuments(memoryInstance).keys()];
            if (!store.closed) {
              await store.erase(namespace, ids, { recordErasure: false });
            }
            removeInstance(namespace, memoryInstance);
            loadedNamespaces.delete(namespace);
            await memoryInstance.remove();
          }),
        );
        closing = Promise.resolve();
      },
      close: () => (closing ??= closeOnce()),
    };
    const closeOnce = async () => {
      removeInstance(namespace, memoryInstance);
      if (openInstances.has(namespace)) {
        return memoryInstance.close();
      }
      // Return decrypted records to RowStore when the last open copy closes so
      // reopening the collection before reload still finds them.
      loadedNamespaces.delete(namespace);
      const documents = currentDocuments(memoryInstance);
      if (!store.closed) {
        for (const [id, doc] of documents) {
          store.addWaitingRecord(namespace, id, doc);
        }
      }
      await memoryInstance.remove();
      documents.clear();
      for (const index of Object.values<any>(
        memoryInstance.internals.byIndex,
      )) {
        index.docsWithIndex.length = 0;
      }
    };
    return instance;
  }

  return {
    name: 'encrypted-rows',
    rxdbVersion: memory.rxdbVersion,
    async createStorageInstance(
      params: RxStorageInstanceCreationParams<any, any>,
    ) {
      if (store.closed) {
        throw new Error('row store closed');
      }
      const namespace = namespaceOf(params);
      const memoryInstance = (await memory.createStorageInstance({
        ...params,
        databaseName: `${params.databaseName}~${sessionId}`,
        multiInstance: false,
      })) as MemoryInstance;
      // Load a collection version's decrypted records into memory once under the
      // write lock, so this tab cannot miss another tab's save while loading.
      let loading = loadedNamespaces.get(namespace);
      if (!loading) {
        loading = withWriteLock(async () => {
          const docs = store.takeWaitingRecords(namespace);
          if (docs.length) {
            const result = await memoryInstance.bulkWrite(
              docs.map((document) => ({ document }) as any),
              'encrypted-rows-hydrate',
            );
            if (result.error.length) {
              throw new Error(
                `could not load ${result.error.length} ${namespace} records`,
              );
            }
          }
          openInstances.set(namespace, [memoryInstance]);
        });
        loadedNamespaces.set(namespace, loading);
        loading.catch(() => loadedNamespaces.delete(namespace));
        await loading;
      } else {
        await loading;
        openInstances.set(namespace, [
          ...(openInstances.get(namespace) ?? []),
          memoryInstance,
        ]);
      }
      return wrapMemoryInstance(memoryInstance, params);
    },
    sync: () => withWriteLock(async () => undefined),
    stop() {
      clearInterval(poll);
      document.removeEventListener('visibilitychange', onVisible);
      channel.close();
    },
  };
}
