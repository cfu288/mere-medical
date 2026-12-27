/* eslint-disable @typescript-eslint/no-explicit-any */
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
import { getRxStorageMemory } from 'rxdb/plugins/storage-memory';
import { RowStore, type RowDoc } from './rowStore';

const memory = getRxStorageMemory();
const POLL_MS = 5000;

export const namespaceOf = (p: {
  collectionName: string;
  schema: { version: number };
}) => `${p.collectionName}@${p.schema.version}`;

// Compare save times as well as revisions because erasing a record and adding
// it again can produce the same revision as the original.
const isSameSave = (a: any, b: any) =>
  a?._rev === b._rev && a._meta.lwt === b._meta.lwt;

export type EncryptedRowsStorage = RxStorage<any, any> & {
  stop: () => void;
  sync: () => Promise<void>;
};

type Inner = RxStorageInstance<any, any, any> & {
  internals: any;
  ensurePersistence?: () => void;
};

/**
 * Creates an RxDB storage backed by encrypted rows in `store`. The storage
 * decrypts records into RxDB memory for queries, writes to `store` before
 * memory, and uses a lock so each tab applies other tabs' writes first.
 */
export function getRxStorageEncryptedRows(
  store: RowStore,
): EncryptedRowsStorage {
  // RxDB memory storage keys global state by databaseName; isolate each session.
  const session = Math.random().toString(36).slice(2, 10);
  const open = new Map<string, Inner[]>();
  const hydrated = new Map<string, Promise<void>>();
  const writeLock = `mere-rows-write:${store.name}`;
  const channel = new BroadcastChannel(`mere-rows:${store.name}`);

  async function catchUp() {
    const applied = store.seq;
    try {
      await applyNewRows();
      if (store.seq > applied) await applyErasedRows(applied);
    } catch (e) {
      store.seq = applied;
      throw e;
    }
  }

  async function applyNewRows() {
    const byNamespace = new Map<string, RowDoc[]>();
    for (const row of await store.readSince()) {
      (
        byNamespace.get(row.namespace) ??
        byNamespace.set(row.namespace, []).get(row.namespace)!
      ).push(row);
    }
    for (const [namespace, rows] of byNamespace) {
      const inner = open.get(namespace)?.[0];
      if (!inner) {
        for (const row of rows) store.park(namespace, row.id, row.doc);
        continue;
      }
      inner.ensurePersistence?.();
      const current: Map<string, any> = inner.internals.documents;
      const writes = rows
        .filter(({ id, doc }) => !isSameSave(current.get(id), doc))
        .map((row) => ({
          previous: current.get(row.id),
          document: row.doc as any,
        }));
      if (!writes.length) continue;
      const result = await inner.bulkWrite(writes, 'encrypted-rows-catch-up');
      if (result.error.length) {
        throw new Error(
          `could not apply ${result.error.length} ${namespace} changes from another tab`,
        );
      }
    }
  }

  // Mark records erased by another tab as deleted here so open screens drop
  // them; an erased row leaves nothing for applyNewRows() to read.
  async function applyErasedRows(since: number) {
    await store.unparkErasedSince(since);
    for (const [namespace, [inner]] of open) {
      inner.ensurePersistence?.();
      const current: Map<string, any> = inner.internals.documents;
      const erased = await store.erasedSince(since, namespace, [
        ...current.keys(),
      ]);
      const writes = erased
        .map((id) => current.get(id))
        .filter((previous) => !previous._deleted)
        .map((previous) => ({
          previous,
          document: {
            ...previous,
            _deleted: true,
            _meta: { ...previous._meta, lwt: now() },
            _rev: createRevision(session, previous),
          },
        }));
      if (!writes.length) continue;
      const result = await inner.bulkWrite(writes, 'encrypted-rows-erased');
      if (result.error.length) {
        throw new Error(
          `could not apply ${result.error.length} ${namespace} deletions from another tab`,
        );
      }
    }
  }

  function locked<T>(fn: () => Promise<T>): Promise<T> {
    return navigator.locks.request(writeLock, async () => {
      if (store.failed) throw store.failed;
      await catchUp();
      return fn();
    }) as Promise<T>;
  }

  async function failStop<T>(fn: () => Promise<T>): Promise<T> {
    try {
      return await fn();
    } catch (e) {
      store.failed ??=
        e instanceof Error
          ? e
          : new Error(`encrypted write failed: ${String(e)}`);
      throw store.failed;
    }
  }

  const later = () => {
    if (!store.closed)
      void locked(async () => undefined).catch(() => undefined);
  };
  const onVisible = () => {
    if (document.visibilityState === 'visible') later();
  };
  channel.onmessage = later;
  document.addEventListener('visibilitychange', onVisible);
  const poll = setInterval(async () => {
    if (store.closed || document.visibilityState !== 'visible') return;
    if ((await store.seqOnDisk().catch(() => store.seq)) > store.seq) later();
  }, POLL_MS);

  function forget(namespace: string, inner: Inner) {
    const left = (open.get(namespace) ?? []).filter((i) => i !== inner);
    if (left.length) open.set(namespace, left);
    else open.delete(namespace);
  }

  function wrap(
    inner: Inner,
    params: RxStorageInstanceCreationParams<any, any>,
  ) {
    const namespace = namespaceOf(params);
    const primaryPath = getPrimaryFieldOfPrimaryKey(
      params.schema.primaryKey,
    ) as string;
    let closed: Promise<void> | undefined;
    const instance: RxStorageInstance<any, any, any> = {
      databaseName: params.databaseName,
      collectionName: params.collectionName,
      schema: params.schema,
      options: params.options,
      internals: inner.internals,
      bulkWrite: (rows: BulkWriteRow<any>[], context: string) =>
        locked(async () => {
          if (
            rows.some((r) => Object.keys(r.document._attachments ?? {}).length)
          ) {
            throw new Error('the encrypted storage does not store attachments');
          }
          inner.ensurePersistence?.();
          // Find writes that conflict with newer data before saving, so rejected
          // writes never reach the disk.
          const categorized = categorizeBulkWriteRows(
            inner as any,
            primaryPath as any,
            inner.internals.documents,
            rows,
            context,
          );
          const winners = [
            ...categorized.bulkInsertDocs,
            ...categorized.bulkUpdateDocs,
          ].map((r) => ({
            namespace,
            id: (r.document as any)[primaryPath],
            doc: r.document,
          }));
          await store.write(winners);
          return failStop(async () => {
            const result = await inner.bulkWrite(rows, context);
            if (result.error.length !== categorized.errors.length) {
              throw new Error('memory and disk disagree on conflicts');
            }
            if (winners.length) channel.postMessage(store.seq);
            return result;
          });
        }),
      findDocumentsById: (ids, withDeleted) =>
        inner.findDocumentsById(ids, withDeleted),
      query: (q) => inner.query(q),
      count: (q) => inner.count(q),
      getAttachmentData: (a, b, c) => inner.getAttachmentData(a, b, c),
      changeStream: () => inner.changeStream(),
      cleanup: (minimumDeletedTime) =>
        locked(async () => {
          inner.ensurePersistence?.();
          const deletedBefore = now() - minimumDeletedTime;
          const documents: Map<string, any> = inner.internals.documents;
          const ids = [...documents]
            .filter(([, doc]) => doc._deleted && doc._meta.lwt <= deletedBefore)
            .map(([id]) => id);
          if (!ids.length) return true;
          await store.erase(namespace, ids, { remember: true });
          return failStop(() => inner.cleanup(minimumDeletedTime));
        }),
      remove: async () => {
        await locked(() =>
          failStop(async () => {
            inner.ensurePersistence?.();
            const ids = [
              ...(inner.internals.documents as Map<string, unknown>).keys(),
            ];
            if (!store.closed)
              await store.erase(namespace, ids, { remember: false });
            forget(namespace, inner);
            hydrated.delete(namespace);
            await inner.remove();
          }),
        );
        closed = Promise.resolve();
      },
      close: () => (closed ??= closeOnce()),
    };
    const closeOnce = async () => {
      forget(namespace, inner);
      if (open.has(namespace)) return inner.close();
      // Return decrypted records to RowStore when the last open copy of a
      // collection closes, so reopening it before the app reloads still finds them.
      hydrated.delete(namespace);
      inner.ensurePersistence?.();
      const documents: Map<string, unknown> = inner.internals.documents;
      if (!store.closed)
        for (const [id, doc] of documents) store.park(namespace, id, doc);
      await inner.remove();
      documents.clear();
      for (const index of Object.values<any>(inner.internals.byIndex)) {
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
      if (store.closed) throw new Error('row store closed');
      const namespace = namespaceOf(params);
      const inner = (await memory.createStorageInstance({
        ...params,
        databaseName: `${params.databaseName}~${session}`,
        multiInstance: false,
      })) as Inner;
      // Load a collection version's decrypted records into memory once under the
      // write lock, so this tab cannot miss another tab's save while loading.
      let hydration = hydrated.get(namespace);
      if (!hydration) {
        hydration = locked(async () => {
          const docs = store.take(namespace);
          if (docs.length) {
            const result = await inner.bulkWrite(
              docs.map((document) => ({ document }) as any),
              'encrypted-rows-hydrate',
            );
            if (result.error.length) {
              throw new Error(
                `could not load ${result.error.length} ${namespace} records`,
              );
            }
          }
          open.set(namespace, [inner]);
        });
        hydrated.set(namespace, hydration);
        hydration.catch(() => hydrated.delete(namespace));
        await hydration;
      } else {
        await hydration;
        open.set(namespace, [...(open.get(namespace) ?? []), inner]);
      }
      return wrap(inner, params);
    },
    sync: () => locked(async () => undefined),
    stop() {
      clearInterval(poll);
      document.removeEventListener('visibilitychange', onVisible);
      channel.close();
    },
  };
}
