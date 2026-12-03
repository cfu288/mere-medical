/* eslint-disable @typescript-eslint/no-explicit-any */
import {
  categorizeBulkWriteRows,
  getPrimaryFieldOfPrimaryKey,
  type BulkWriteRow,
  type RxStorage,
  type RxStorageInstance,
  type RxStorageInstanceCreationParams,
} from 'rxdb';
import { getRxStorageMemory } from 'rxdb/plugins/storage-memory';
import { RowStore, type RowDoc } from './rowStore';

/**
 * RxDB storage for encrypted users: queries run on RxDB's memory storage,
 * and every write is on disk as encrypted rows before it is acknowledged.
 *
 * Tabs are peers. Each tab holds its own decrypted copy, and the rows on
 * disk are the only shared truth:
 * - Every write, in every tab, runs under one Web Lock.
 * - Under the lock a tab first reads the rows other tabs wrote since it last
 *   looked (by sequence number) and applies them to its memory, so a write
 *   is judged against the latest data and conflicts come back as 409s.
 * - It then stores the winning documents, and only after the transaction
 *   commits applies the write to memory, which emits the change events.
 * - It posts a hint. Other tabs catch up on the hint, when they become
 *   visible, and on a slow poll, so a lost hint only delays an update.
 *
 * A failure after the disk may have changed stops every later write in this
 * tab; reads keep working and a reload recovers.
 */
const memory = getRxStorageMemory();
const POLL_MS = 5000;

export const namespaceOf = (p: {
  collectionName: string;
  schema: { version: number };
}) => `${p.collectionName}@${p.schema.version}`;

export type EncryptedRowsStorage = RxStorage<any, any> & {
  stop: () => void;
  /** Resolves once this tab's copy holds everything other tabs have written. */
  sync: () => Promise<void>;
};

type Inner = RxStorageInstance<any, any, any> & {
  internals: any;
  ensurePersistence?: () => void;
};

export function getRxStorageEncryptedRows(
  store: RowStore,
): EncryptedRowsStorage {
  // Memory state is keyed by database name; a token keeps a closed store's state out of the next one.
  const session = Math.random().toString(36).slice(2, 10);
  const open = new Map<string, Inner[]>();
  const hydrated = new Map<string, Promise<void>>();
  const writeLock = `mere-rows-write:${store.name}`;
  const channel = new BroadcastChannel(`mere-rows:${store.name}`);

  /** Applies rows other tabs wrote, as writes that carry this tab's current document as `previous`. */
  async function catchUp() {
    const byNs = new Map<string, RowDoc[]>();
    for (const row of await store.readSince()) {
      (byNs.get(row.ns) ?? byNs.set(row.ns, []).get(row.ns)!).push(row);
    }
    for (const [ns, rows] of byNs) {
      const inner = open.get(ns)?.[0];
      if (!inner) {
        for (const row of rows) store.park(ns, row.id, row.doc);
        continue;
      }
      inner.ensurePersistence?.();
      const current: Map<string, any> = inner.internals.documents;
      const writes = rows
        .filter((row) => current.get(row.id)?._rev !== (row.doc as any)._rev)
        .map((row) => ({
          previous: current.get(row.id),
          document: row.doc as any,
        }));
      if (!writes.length) continue;
      const result = await inner.bulkWrite(writes, 'encrypted-rows-catch-up');
      if (result.error.length) {
        throw new Error(
          `could not apply ${result.error.length} ${ns} changes from another tab`,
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

  function forget(ns: string, inner: Inner) {
    const left = (open.get(ns) ?? []).filter((i) => i !== inner);
    if (left.length) open.set(ns, left);
    else open.delete(ns);
  }

  function wrap(
    inner: Inner,
    params: RxStorageInstanceCreationParams<any, any>,
  ) {
    const ns = namespaceOf(params);
    const primaryPath = getPrimaryFieldOfPrimaryKey(
      params.schema.primaryKey,
    ) as string;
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
          // The memory storage's own categorization, so only winning writes reach the disk.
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
            ns,
            id: (r.document as any)[primaryPath],
            doc: r.document,
          }));
          return failStop(async () => {
            await store.write(winners);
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
      // Deleted documents are kept as rows. Purging one would remove the only trace of its deletion: a tab
      // that still holds the document and catches up later would never learn of it, and a later sync needs
      // the tombstone too.
      cleanup: async () => true,
      remove: () =>
        locked(() =>
          failStop(async () => {
            inner.ensurePersistence?.();
            const ids = [
              ...(inner.internals.documents as Map<string, unknown>).keys(),
            ];
            if (!store.closed)
              await store.write(
                [],
                ids.map((id) => ({ ns, id })),
              );
            forget(ns, inner);
            hydrated.delete(ns);
            await inner.remove();
          }),
        ),
      close: async () => {
        forget(ns, inner);
        if (open.has(ns)) return inner.close();
        // The last instance gives its documents back, so a reopen in this session still has them.
        hydrated.delete(ns);
        inner.ensurePersistence?.();
        const documents: Map<string, unknown> = inner.internals.documents;
        if (!store.closed)
          for (const [id, doc] of documents) store.park(ns, id, doc);
        await inner.remove();
        documents.clear();
        for (const index of Object.values<any>(inner.internals.byIndex)) {
          index.docsWithIndex.length = 0;
        }
      },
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
      const ns = namespaceOf(params);
      const inner = (await memory.createStorageInstance({
        ...params,
        databaseName: `${params.databaseName}~${session}`,
        multiInstance: false,
      })) as Inner;
      // Once per namespace, even for instances created in the same tick; under the write lock, so no other
      // tab's write lands between handing over the documents and registering for catch-up.
      let hydration = hydrated.get(ns);
      if (!hydration) {
        hydration = locked(async () => {
          const docs = store.take(ns);
          if (docs.length) {
            const result = await inner.bulkWrite(
              docs.map((document) => ({ document }) as any),
              'encrypted-rows-hydrate',
            );
            if (result.error.length) {
              throw new Error(
                `could not load ${result.error.length} ${ns} records`,
              );
            }
          }
          open.set(ns, [inner]);
        });
        hydrated.set(ns, hydration);
        hydration.catch(() => hydrated.delete(ns));
        await hydration;
      } else {
        await hydration;
        open.set(ns, [...(open.get(ns) ?? []), inner]);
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
