/* eslint-disable @typescript-eslint/no-explicit-any */
// Copies records into another database for every flow that needs it: updating
// from the previous release, turning the password on or off, and importing a
// backup. Reads each record back and stops if one is missing or differs, so
// that no flow continues with an incomplete copy.

import type { RxDatabase } from 'rxdb';

export type CopyBatch = { collection: string; docs: any[] };

/**
 * Checks that a copied record kept everything the source record had; extra
 * fields in the stored record are fine because RxDB can add schema defaults
 * on insert.
 */
export function containsEveryField(stored: unknown, source: unknown): boolean {
  if (Array.isArray(source)) {
    return (
      Array.isArray(stored) &&
      stored.length === source.length &&
      source.every((item, index) => containsEveryField(stored[index], item))
    );
  }
  if (source && typeof source === 'object') {
    if (!stored || typeof stored !== 'object' || Array.isArray(stored))
      return false;
    return Object.entries(source as Record<string, unknown>).every(
      ([key, value]) =>
        value === undefined ||
        containsEveryField((stored as Record<string, unknown>)[key], value),
    );
  }
  return stored === source;
}

export async function copyInto(
  target: RxDatabase<any>,
  batches: AsyncIterable<CopyBatch> | Iterable<CopyBatch>,
  onProgress: (copied: number) => void = () => undefined,
  options: { replaceExisting?: boolean } = {},
): Promise<number> {
  const countsBefore = new Map<string, number>();
  const writtenCounts = new Map<string, number>();
  let writtenTotal = 0;
  for await (const { collection: name, docs } of batches) {
    const collection: any = target.collections[name];
    if (!collection || !docs.length) continue;
    if (!countsBefore.has(name))
      countsBefore.set(name, await collection.count().exec());
    const writeResult = options.replaceExisting
      ? await collection.bulkUpsert(docs)
      : await collection.bulkInsert(docs);
    if (writeResult.error.length) {
      throw new Error(
        `${writeResult.error.length} ${name} records could not be copied`,
      );
    }
    const primaryPath: string = collection.schema.primaryPath;
    const stored: Map<string, any> = await collection
      .findByIds(docs.map((doc) => doc[primaryPath]))
      .exec();
    for (const doc of docs) {
      const storedDoc = stored.get(doc[primaryPath]);
      if (!storedDoc || !containsEveryField(storedDoc.toMutableJSON(), doc)) {
        throw new Error(
          `${name} record ${doc[primaryPath]} is missing or differs after the copy`,
        );
      }
    }
    writtenCounts.set(name, (writtenCounts.get(name) ?? 0) + docs.length);
    writtenTotal += docs.length;
    onProgress(writtenTotal);
  }
  if (options.replaceExisting) return writtenTotal;
  for (const [name, count] of writtenCounts) {
    const countAfter = await target.collections[name].count().exec();
    if (countAfter !== (countsBefore.get(name) ?? 0) + count) {
      throw new Error(
        `${name} holds ${countAfter} records after copying ${count}`,
      );
    }
  }
  return writtenTotal;
}
