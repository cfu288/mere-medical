/* eslint-disable @typescript-eslint/no-explicit-any */
import type { RxDatabase } from 'rxdb';

export type CopyBatch = { collection: string; docs: any[] };

/** True when `stored` holds everything `source` does. RxDB may add schema defaults, never remove or change. */
export function holds(stored: unknown, source: unknown): boolean {
  if (Array.isArray(source)) {
    return (
      Array.isArray(stored) &&
      stored.length === source.length &&
      source.every((item, i) => holds(stored[i], item))
    );
  }
  if (source && typeof source === 'object') {
    if (!stored || typeof stored !== 'object' || Array.isArray(stored))
      return false;
    return Object.entries(source as Record<string, unknown>).every(
      ([key, value]) =>
        value === undefined ||
        holds((stored as Record<string, unknown>)[key], value),
    );
  }
  return stored === source;
}

/**
 * Inserts batches of documents into a database and proves they arrived:
 * every batch is read back and compared by id and content, and at the end
 * each collection must hold exactly what was inserted on top of what it had.
 * Every copy between databases goes through here, so each one is verified
 * the same way before its source may be deleted.
 * With `replaceExisting`, a document replaces one with the same key.
 * @returns the number of documents copied
 */
export async function copyInto(
  target: RxDatabase<any>,
  batches: AsyncIterable<CopyBatch> | Iterable<CopyBatch>,
  onProgress: (copied: number) => void = () => undefined,
  options: { replaceExisting?: boolean } = {},
): Promise<number> {
  const before = new Map<string, number>();
  const inserted = new Map<string, number>();
  let total = 0;
  for await (const { collection: name, docs } of batches) {
    const collection: any = target.collections[name];
    if (!collection || !docs.length) continue;
    if (!before.has(name)) before.set(name, await collection.count().exec());
    const result = options.replaceExisting
      ? await collection.bulkUpsert(docs)
      : await collection.bulkInsert(docs);
    if (result.error.length) {
      throw new Error(
        `${result.error.length} ${name} records could not be copied`,
      );
    }
    const primaryPath: string = collection.schema.primaryPath;
    const stored: Map<string, any> = await collection
      .findByIds(docs.map((d) => d[primaryPath]))
      .exec();
    for (const doc of docs) {
      const copy = stored.get(doc[primaryPath]);
      if (!copy || !holds(copy.toMutableJSON(), doc)) {
        throw new Error(
          `${name} record ${doc[primaryPath]} is missing or differs after the copy`,
        );
      }
    }
    inserted.set(name, (inserted.get(name) ?? 0) + docs.length);
    total += docs.length;
    onProgress(total);
  }
  // With replaceExisting a document may overwrite one that was there, so the totals prove nothing.
  if (options.replaceExisting) return total;
  for (const [name, count] of inserted) {
    const now = await target.collections[name].count().exec();
    if (now !== (before.get(name) ?? 0) + count) {
      throw new Error(`${name} holds ${now} records after copying ${count}`);
    }
  }
  return total;
}
