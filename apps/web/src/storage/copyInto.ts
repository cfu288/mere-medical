/* eslint-disable @typescript-eslint/no-explicit-any */
// Copies record batches into a target database and verifies every written
// record. Throws on any mismatch so callers do not proceed with an incomplete
// copy.

import type { RxDatabase } from 'rxdb';

export type CopyBatch = { collection: string; docs: any[] };

/**
 * Checks that a stored record kept every defined field from the original
 * during a database copy. It allows extra fields on the stored record
 * because RxDB can add schema defaults on insert.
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
 * Copies records into an empty database, checks each stored record, and
 * returns how many it copied. It skips collections that the target does not
 * have. If it throws, delete the target, because it may hold only part of the
 * records.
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
    if (!collection || !docs.length) {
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
  // RxDB's Dexie storage returns a record by ID but leaves it out of queries
  // when an indexed field such as user_id is missing, so the counts must also
  // match.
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
