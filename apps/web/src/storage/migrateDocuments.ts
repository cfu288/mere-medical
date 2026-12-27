/* eslint-disable @typescript-eslint/no-explicit-any */
// RxDB migrates only the records in a database that it opens. The app reads
// backup files and RxDB 13 databases without opening them in RxDB, so RxDB
// never migrates their records. This file runs the same migration strategies
// on those records.

import type { CollectionSpec } from './collections';

const META_FIELDS = ['_rev', '_meta', '_attachments', '_deleted'];

function primaryOf(schema: CollectionSpec['schema'], doc: any): string {
  const { primaryKey } = schema;
  if (typeof primaryKey === 'string') {
    return doc[primaryKey];
  }
  const valueAt = (path: string) =>
    path.split('.').reduce((value, field) => value?.[field], doc);
  return primaryKey.fields.map(valueAt).join(primaryKey.separator);
}

async function migrateDocument(spec: CollectionSpec, from: number, doc: any) {
  let migrated: any = structuredClone(doc);
  for (let version = from + 1; version <= spec.schema.version; version++) {
    const migrate = spec.migrationStrategies[version];
    if (!migrate) {
      throw new Error(`missing migration strategy ${version}`);
    }
    migrated = await migrate(migrated);
    if (migrated === null || migrated === undefined) {
      return null;
    }
  }
  for (const field of META_FIELDS) {
    delete migrated[field];
  }
  return migrated;
}

/**
 * Upgrades records saved by an older version of Mere to the current schema.
 * Share one `seenKeys` set per collection and pass the newest schema version
 * first, because only the first copy of a record is kept. Throws if a
 * migration step is missing.
 */
export async function migrateDocuments(
  spec: CollectionSpec,
  from: number,
  docs: any[],
  seenKeys: Set<string>,
): Promise<any[]> {
  const migratedDocs: any[] = [];
  for (const doc of docs) {
    if (doc._deleted) {
      continue;
    }
    const migrated = await migrateDocument(spec, from, doc);
    if (!migrated) {
      continue;
    }
    const key = primaryOf(spec.schema, migrated);
    if (seenKeys.has(key)) {
      continue;
    }
    seenKeys.add(key);
    migratedDocs.push(migrated);
  }
  return migratedDocs;
}
