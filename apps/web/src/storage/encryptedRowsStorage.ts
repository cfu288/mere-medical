/* eslint-disable @typescript-eslint/no-explicit-any */
import {
  categorizeBulkWriteRows,
  createRevision,
  getPrimaryFieldOfPrimaryKey,
  now,
  type RxStorage,
  type RxStorageInstance,
  type RxStorageInstanceCreationParams,
} from 'rxdb';
import {
  getRxStorageMemory,
  type MemoryStorageInternals,
  type RxStorageInstanceMemory,
  type RxStorageMemoryInstanceCreationOptions,
} from 'rxdb/plugins/storage-memory';
import { RowStore, type RowDoc } from './rowStore';

const memory = getRxStorageMemory();

const POLL_INTERVAL_MS = 5000;

export const namespaceOf = (params: {
  collectionName: string;
  schema: { version: number };
}) => `${params.collectionName}@${params.schema.version}`;

/**
 * `_rev` is the RxDB revision and `_meta.lwt` is the last-write timestamp.
 * Checking both catches a record that was erased and re-added with the same
 * revision, while `_rev` still distinguishes writes from different tabs.
 */
const isSameSave = (a: any, b: any) =>
  a?._rev === b._rev && a._meta.lwt === b._meta.lwt;

type Internals = MemoryStorageInternals<any>;
type Options = RxStorageMemoryInstanceCreationOptions;
type MemoryInstance = RxStorageInstanceMemory<any>;

export interface EncryptedRowsStorage extends RxStorage<Internals, Options> {
  stop(): void;
  sync(): Promise<void>;
}

type EncryptedRowsStorageInstance<RxDocType> = RxStorageInstance<
  RxDocType,
  Internals,
  Options
>;

/**
 * Flushes RxDB's deferred index writes so `internals.documents` is current.
 */
function currentDocuments(memoryInstance: MemoryInstance): Map<string, any> {
  memoryInstance.ensurePersistence();
  return memoryInstance.internals.documents as Map<string, any>;
}

function groupByNamespace(rows: RowDoc[]): Map<string, RowDoc[]> {
  const byNamespace = new Map<string, RowDoc[]>();
  for (const row of rows) {
    let list = byNamespace.get(row.namespace);
    if (!list) {
      list = [];
      byNamespace.set(row.namespace, list);
    }
    list.push(row);
  }
  return byNamespace;
}

function toWriteError(error: unknown): Error {
  if (error instanceof Error) {
    return error;
  }
  return new Error(`encrypted write failed: ${String(error)}`);
}

function createTombstone(sessionId: string, previous: any): any {
  return {
    ...previous,
    _deleted: true,
    _meta: { ...previous._meta, lwt: now() },
    _rev: createRevision(sessionId, previous),
  };
}

/**
 * Connects RxDB's in-memory storage in one tab to the encrypted `RowStore` on
 * disk. RxDB cannot sort or filter encrypted values, so each open namespace
 * keeps a decrypted copy in memory. `store` holds encrypted rows on disk and
 * records for closed namespaces until they open. Stays in sync with other tabs
 * until `stop()` cleans up.
 */
class EncryptedRowsSession {
  // RxDB memory storage shares a global Map keyed by databaseName even when
  // multiInstance is false, so each session needs a unique suffix.
  private readonly sessionId = crypto.randomUUID();
  // Instances for a namespace share one in-memory store, so [0] covers all
  // of them.
  private readonly openInstances = new Map<string, MemoryInstance[]>();
  private readonly loadedNamespaces = new Map<string, Promise<void>>();
  // Blocks locked operations until reload after a failure that may leave disk
  // and memory out of sync.
  private writeFailure: Error | undefined;
  private readonly writeLockName: string;
  private readonly channel: BroadcastChannel;
  private readonly pollTimer: ReturnType<typeof setInterval>;

  constructor(private readonly store: RowStore) {
    this.writeLockName = `mere-rows-write:${store.name}`;
    this.channel = new BroadcastChannel(`mere-rows:${store.name}`);
    this.channel.onmessage = this.triggerBackgroundSync;
    document.addEventListener('visibilitychange', this.onVisibilityChange);
    this.pollTimer = setInterval(async () => {
      if (this.store.closed || document.visibilityState !== 'visible') {
        return;
      }
      const diskSeq = await this.store.seqOnDisk().catch(() => this.store.seq);
      if (diskSeq > this.store.seq) {
        this.triggerBackgroundSync();
      }
    }, POLL_INTERVAL_MS);
  }

  private readonly triggerBackgroundSync = (): void => {
    if (!this.store.closed) {
      void this.withWriteLock(async () => undefined).catch(() => undefined);
    }
  };

  private readonly onVisibilityChange = (): void => {
    if (document.visibilityState === 'visible') {
      this.triggerBackgroundSync();
    }
  };

  /**
   * Runs `operation` under a cross-tab browser lock. Stops if an earlier
   * write failed, and pulls newer disk changes from other tabs first. All
   * writes, cleanups, opens, and syncs use this so memory stays current.
   */
  private withWriteLock<T>(operation: () => Promise<T>): Promise<T> {
    return navigator.locks.request(this.writeLockName, async () => {
      if (this.writeFailure) {
        throw this.writeFailure;
      }
      await this.pullRemoteChanges();
      return operation();
    }) as Promise<T>;
  }

  /**
   * Records `writeFailure` if `operation` throws, blocking later locked
   * operations until reload. Used after disk already changed, since a failed
   * memory update leaves memory and disk out of sync and later saves could
   * corrupt disk.
   */
  private async blockSavesOnFailure<T>(
    operation: () => Promise<T>,
  ): Promise<T> {
    try {
      return await operation();
    } catch (error) {
      this.writeFailure ??= toWriteError(error);
      throw this.writeFailure;
    }
  }

  /**
   * Syncs disk changes since `store.seq` (this tab's last-seen write counter).
   * Rewinding it on error is safe because re-applying changes is a no-op.
   */
  private async pullRemoteChanges(): Promise<void> {
    const seqBefore = this.store.seq;
    try {
      await this.applyRemoteSaves();
      if (this.store.seq > seqBefore) {
        await this.applyRemoteErasures(seqBefore);
      }
    } catch (error) {
      this.store.seq = seqBefore;
      throw error;
    }
  }

  private async applyRemoteSaves(): Promise<void> {
    const byNamespace = groupByNamespace(await this.store.readUnreadRows());
    for (const [namespace, rows] of byNamespace) {
      const memoryInstance = this.openInstances.get(namespace)?.[0];
      if (!memoryInstance) {
        for (const row of rows) {
          this.store.addWaitingRecord(namespace, row.id, row.doc);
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

  /**
   * A record erased and recreated between syncs is left alone because
   * `erasedSince` verifies the key is still missing on disk.
   */
  private async applyRemoteErasures(since: number): Promise<void> {
    await this.store.dropErasedWaitingRecords(since);
    for (const [namespace, [memoryInstance]] of this.openInstances) {
      const documents = currentDocuments(memoryInstance);
      const erased = await this.store.erasedSince(since, namespace, [
        ...documents.keys(),
      ]);
      const writes = erased
        .map((id) => documents.get(id))
        .filter((previous) => !previous._deleted)
        .map((previous) => ({
          previous,
          document: createTombstone(this.sessionId, previous),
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

  private addOpenInstance(
    namespace: string,
    memoryInstance: MemoryInstance,
  ): void {
    const existing = this.openInstances.get(namespace) ?? [];
    this.openInstances.set(namespace, [...existing, memoryInstance]);
  }

  private removeOpenInstance(
    namespace: string,
    memoryInstance: MemoryInstance,
  ): void {
    const remaining = (this.openInstances.get(namespace) ?? []).filter(
      (instance) => instance !== memoryInstance,
    );
    if (remaining.length) {
      this.openInstances.set(namespace, remaining);
    } else {
      this.openInstances.delete(namespace);
    }
  }

  /**
   * Loads `store` records for `namespace` into `memoryInstance`. Runs under
   * the write lock so other tabs' changes arrive first. Overlapping calls wait
   * for and share the first load.
   */
  private async openNamespace(
    namespace: string,
    memoryInstance: MemoryInstance,
  ): Promise<void> {
    const existingLoad = this.loadedNamespaces.get(namespace);
    if (existingLoad) {
      await existingLoad;
      this.addOpenInstance(namespace, memoryInstance);
      return;
    }

    const loading = this.withWriteLock(async () => {
      const docs = this.store.takeWaitingRecords(namespace);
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
      this.openInstances.set(namespace, [memoryInstance]);
    });
    this.loadedNamespaces.set(namespace, loading);
    loading.catch(() => this.loadedNamespaces.delete(namespace));
    await loading;
  }

  private async closeInstance(
    namespace: string,
    memoryInstance: MemoryInstance,
  ): Promise<void> {
    this.removeOpenInstance(namespace, memoryInstance);
    if (this.openInstances.has(namespace)) {
      return memoryInstance.close();
    }
    // Move records back into `store` before yielding to `remove()`, so a
    // concurrent sync or reopen sees them in waiting records.
    this.loadedNamespaces.delete(namespace);
    const documents = currentDocuments(memoryInstance);
    if (!this.store.closed) {
      for (const [id, doc] of documents) {
        this.store.addWaitingRecord(namespace, id, doc);
      }
    }
    // `close()` keeps the collection in RxDB's global state map; `remove()`
    // drops it, and clearing the maps frees this instance's references.
    await memoryInstance.remove();
    documents.clear();
    for (const index of Object.values<any>(memoryInstance.internals.byIndex)) {
      index.docsWithIndex.length = 0;
    }
  }

  private wrapInstance<RxDocType>(
    memoryInstance: MemoryInstance,
    params: RxStorageInstanceCreationParams<RxDocType, Options>,
  ): EncryptedRowsStorageInstance<RxDocType> {
    const namespace = namespaceOf(params);
    const primaryPath = getPrimaryFieldOfPrimaryKey(
      params.schema.primaryKey,
    ) as string;
    let closing: Promise<void> | undefined;

    const bulkWrite: EncryptedRowsStorageInstance<RxDocType>['bulkWrite'] = (
      rows,
      context,
    ) =>
      this.withWriteLock(async () => {
        const hasAttachments = rows.some(
          (row) => Object.keys(row.document._attachments ?? {}).length > 0,
        );
        if (hasAttachments) {
          throw new Error('the encrypted storage does not store attachments');
        }
        // Pre-check against memory so rejected writes never reach disk;
        // `memoryInstance.bulkWrite` runs `categorizeBulkWriteRows` on the same
        // documents map under this lock.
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
        // Write disk before memory so a failed disk write leaves memory untouched.
        await this.store.write(acceptedWrites);
        return this.blockSavesOnFailure(async () => {
          const result = await memoryInstance.bulkWrite(rows, context);
          if (result.error.length !== categorized.errors.length) {
            throw new Error('memory and disk disagree on conflicts');
          }
          if (acceptedWrites.length) {
            this.channel.postMessage(this.store.seq);
          }
          return result;
        });
      });

    const cleanup: EncryptedRowsStorageInstance<RxDocType>['cleanup'] = (
      minimumDeletedTime,
    ) =>
      this.withWriteLock(async () => {
        const deletedBefore = now() - minimumDeletedTime;
        const ids = [...currentDocuments(memoryInstance)]
          .filter(([, doc]) => doc._deleted && doc._meta.lwt <= deletedBefore)
          .map(([id]) => id);
        if (!ids.length) {
          return true;
        }
        await this.store.erase(namespace, ids, { recordErasure: true });
        return this.blockSavesOnFailure(() =>
          memoryInstance.cleanup(minimumDeletedTime),
        );
      });

    const remove: EncryptedRowsStorageInstance<RxDocType>['remove'] =
      async () => {
        await this.withWriteLock(() =>
          this.blockSavesOnFailure(async () => {
            const ids = [...currentDocuments(memoryInstance).keys()];
            if (!this.store.closed) {
              // Skip the disk marker that tells other tabs to delete missing
              // rows, so dropping a collection doesn't wipe their open docs.
              await this.store.erase(namespace, ids, { recordErasure: false });
            }
            this.removeOpenInstance(namespace, memoryInstance);
            this.loadedNamespaces.delete(namespace);
            await memoryInstance.remove();
          }),
        );
        closing = Promise.resolve();
      };

    return {
      databaseName: params.databaseName,
      collectionName: params.collectionName,
      schema: params.schema,
      options: params.options,
      internals: memoryInstance.internals,
      bulkWrite,
      findDocumentsById: (ids, withDeleted) =>
        memoryInstance.findDocumentsById(ids, withDeleted),
      query: (q) => memoryInstance.query(q),
      count: (q) => memoryInstance.count(q),
      getAttachmentData: (docId, attachmentId, digest) =>
        memoryInstance.getAttachmentData(docId, attachmentId, digest),
      changeStream: () => memoryInstance.changeStream(),
      cleanup,
      remove,
      close: () => {
        if (!closing) {
          closing = this.closeInstance(namespace, memoryInstance);
        }
        return closing;
      },
    };
  }

  async createInstance<RxDocType>(
    params: RxStorageInstanceCreationParams<RxDocType, Options>,
  ): Promise<EncryptedRowsStorageInstance<RxDocType>> {
    if (this.store.closed) {
      throw new Error('row store closed');
    }
    const namespace = namespaceOf(params);
    const memoryInstance = (await memory.createStorageInstance({
      ...params,
      databaseName: `${params.databaseName}~${this.sessionId}`,
      multiInstance: false,
    })) as MemoryInstance;
    await this.openNamespace(namespace, memoryInstance);
    return this.wrapInstance(memoryInstance, params);
  }

  sync(): Promise<void> {
    return this.withWriteLock(async () => undefined);
  }

  stop(): void {
    clearInterval(this.pollTimer);
    document.removeEventListener('visibilitychange', this.onVisibilityChange);
    this.channel.close();
  }
}

/**
 * Exposes an {@link EncryptedRowsSession} as an RxDB storage.
 */
export function getRxStorageEncryptedRows(
  store: RowStore,
): EncryptedRowsStorage {
  const session = new EncryptedRowsSession(store);
  return {
    name: 'encrypted-rows',
    rxdbVersion: memory.rxdbVersion,
    createStorageInstance: (params) => session.createInstance(params),
    sync: () => session.sync(),
    stop: () => session.stop(),
  };
}
