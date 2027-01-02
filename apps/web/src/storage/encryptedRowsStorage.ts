/* eslint-disable @typescript-eslint/no-explicit-any */
import {
  categorizeBulkWriteRows,
  getPrimaryFieldOfPrimaryKey,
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

const CATCH_UP_WRITE = 'encrypted-rows-catch-up';
const HYDRATE_WRITE = 'encrypted-rows-hydrate';
const ROWS_CHANGED = 'rows-changed';

const namespaceOf = (params: {
  collectionName: string;
  schema: { version: number };
}) => `${params.collectionName}@${params.schema.version}`;

/**
 * Reports whether two saved RxDB documents represent the same write.
 *
 * Checking both `_rev` and `_meta.lwt` catches erased and re-added records.
 *
 * @param a Existing in-memory document, or `undefined` if not yet stored.
 * @param b Incoming document read from disk.
 * @returns `true` if both documents have the same revision and write time.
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
 * Returns the live document map for an in-memory RxDB storage instance.
 *
 * Flushes RxDB's deferred index writes so `internals.documents` is current.
 *
 * @param memoryInstance Backing in-memory storage instance to flush and read.
 * @returns Map from document primary key to the latest stored document.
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

/**
 * Connects one open `RowStore` to RxDB's in-memory storage and cross-tab sync.
 *
 * Each collection namespace loads its decrypted rows from `RowStore` on first
 * open and returns them to the waiting buffer when its last instance closes.
 * Writes take a cross-tab Web Lock, pull newer rows from disk, persist to
 * `RowStore` before updating memory, and notify other tabs over a
 * `BroadcastChannel` with a visibility check and fallback poll. If a change
 * fails after disk may have been updated, further locked operations stay
 * blocked until reload. Call `stop` to clear timers and listeners on close.
 */
class EncryptedRowsSession {
  // RxDB memory storage shares a global Map by databaseName, so each session needs a unique suffix.
  private readonly sessionId = crypto.randomUUID();
  // Instances for a namespace share one store, so [0] covers all.
  private readonly openInstances = new Map<string, MemoryInstance[]>();
  private readonly loadedNamespaces = new Map<string, Promise<void>>();
  // Blocks locked operations until reload after a disk/memory mismatch.
  private writeFailure: unknown;
  private readonly writeLockName: string;
  private readonly channel: BroadcastChannel;
  private readonly pollTimer: ReturnType<typeof setInterval>;

  constructor(private readonly store: RowStore) {
    this.writeLockName = `mere-rows-write:${store.name}`;
    this.channel = new BroadcastChannel(`mere-rows:${store.name}`);
    this.channel.onmessage = this.triggerBackgroundSync;
    document.addEventListener('visibilitychange', this.onVisibilityChange);
    // Fallback poll if a BroadcastChannel message is missed.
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
   * Serializes writes across tabs and pulls newer disk changes first.
   *
   * Rejects immediately if an earlier failure blocked further saves.
   *
   * @param operation Async work to run while holding the cross-tab write lock.
   * @returns The value resolved by `operation`.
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
   * Runs `operation` and records any error to block later locked operations.
   *
   * Use this once disk may have changed so a failure blocks further saves
   * until reload instead of letting memory and disk drift apart.
   *
   * @param operation Async work whose failure must block subsequent saves.
   * @returns The value resolved by `operation`.
   */
  private async blockSavesOnFailure<T>(
    operation: () => Promise<T>,
  ): Promise<T> {
    try {
      return await operation();
    } catch (error) {
      this.writeFailure ??= error;
      throw this.writeFailure;
    }
  }

  private async pullRemoteChanges(): Promise<void> {
    const { documents, seq } = await this.store.readUnreadRows();
    await this.applyRemoteSaves(documents);
    this.store.seq = seq;
  }

  private async applyRemoteSaves(remoteRows: RowDoc[]): Promise<void> {
    const byNamespace = groupByNamespace(remoteRows);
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
      const result = await memoryInstance.bulkWrite(writes, CATCH_UP_WRITE);
      if (result.error.length) {
        throw new Error(
          `could not apply ${result.error.length} ${namespace} changes from another tab`,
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
          HYDRATE_WRITE,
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
    // Return records to store before remove() yields.
    this.loadedNamespaces.delete(namespace);
    const documents = currentDocuments(memoryInstance);
    if (!this.store.closed) {
      for (const [id, doc] of documents) {
        this.store.addWaitingRecord(namespace, id, doc);
      }
    }
    // remove() drops the collection from RxDB's global map (close() does not).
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
        // Pre-check against memory under lock so rejected writes never reach disk.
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
            this.channel.postMessage(ROWS_CHANGED);
          }
          return result;
        });
      });

    const remove: EncryptedRowsStorageInstance<RxDocType>['remove'] =
      async () => {
        await this.withWriteLock(() =>
          this.blockSavesOnFailure(async () => {
            const ids = [...currentDocuments(memoryInstance).keys()];
            await this.store.erase(namespace, ids);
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
      cleanup: async () => {
        // RxDB only calls cleanup from plugins Mere does not install.
        throw new Error('the encrypted storage does not erase deleted records');
      },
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
 * Creates an RxDB storage backed by an open `RowStore` and in-memory tables.
 *
 * Pass `multiInstance: false` to `createRxDatabase` because tabs sync through
 * `RowStore` rather than RxDB multi-instance. Call `stop` on the returned
 * storage when closing the database to clear timers and listeners. Attachments
 * and RxDB `cleanup` are not supported and will throw.
 *
 * @param store Open encrypted row store used for persistence and syncing.
 * @returns Storage adapter with `sync` and `stop` controls for the session.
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
