/* eslint-disable @typescript-eslint/no-explicit-any */

import type { RxDatabase } from 'rxdb';

export type CopyBatch = { collection: string; docs: any[] };

export const COPY_BATCH_SIZE = 500;

export function* splitIntoBatches(
  docs: any[],
  size = COPY_BATCH_SIZE,
): Generator<any[]> {
  for (let i = 0; i < docs.length; i += size) {
    yield docs.slice(i, i + size);
  }
}

/** Allows extra fields on `stored` since RxDB adds schema defaults on insert. */
function containsEveryField(stored: unknown, source: unknown): boolean {
  if (Array.isArray(source)) {
    return (
      Array.isArray(stored) &&
      stored.length === source.length &&
      source.every((item, index) => containsEveryField(stored[index], item))
    );
  }
  if (source && typeof source === 'object') {
    if (!stored || typeof stored !== 'object' || Array.isArray(stored)) {
      return false;
    }
    return Object.entries(source as Record<string, unknown>).every(
      ([key, value]) =>
        value === undefined ||
        containsEveryField((stored as Record<string, unknown>)[key], value),
    );
  }
  return stored === source;
}

/**
 * Inserts `batches` into `target`, reading back and checking every record and
 * collection count; `target` must already be empty, and a batch for a
 * collection absent from `target` throws. Delete `target` if this throws, as
 * partial writes are not rolled back.
 */
export async function copyInto(
  target: RxDatabase<any>,
  batches: AsyncIterable<CopyBatch> | Iterable<CopyBatch>,
  onProgress: (copied: number) => void = () => undefined,
): Promise<number> {
  const writtenCounts = new Map<string, number>();
  let writtenTotal = 0;
  for await (const { collection: name, docs } of batches) {
    const collection: any = target.collections[name];
    if (!collection) {
      throw new Error(`${name} is not a collection in the new database`);
    }
    if (!docs.length) {
      continue;
    }
    const writeResult = await collection.bulkInsert(docs);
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
  // Looking up by ID still finds records with missing indexed fields, even
  // though queries using the affected index miss them.
  for (const [name, writtenCount] of writtenCounts) {
    const foundCount = await target.collections[name].count().exec();
    if (foundCount !== writtenCount) {
      throw new Error(
        `queries find ${foundCount} of the ${writtenCount} copied ${name} records`,
      );
    }
  }
  return writtenTotal;
}
