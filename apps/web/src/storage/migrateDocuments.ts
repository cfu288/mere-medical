/* eslint-disable @typescript-eslint/no-explicit-any */

import type { CollectionSpec } from './collections';

// Strategies run here without RxDB's second collection argument.
type MigrateWithoutCollection = (doc: any) => any;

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
    const migrate = spec.migrationStrategies[version] as
      | MigrateWithoutCollection
      | undefined;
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
 * Migrates documents from version `from` to the current schema, skipping
 * deleted records and duplicate primary keys, and strips RxDB metadata fields.
 * Pass the newest version first when sharing `seenKeys` across versions so
 * newer records win.
 *
 * @param spec Target collection schema and migration strategies.
 * @param from Schema version that `docs` currently match.
 * @param docs Raw documents to migrate without modifying them in place.
 * @param seenKeys Migrated primary keys already kept, updated in place.
 * @returns Resolves to the kept migrated documents, excluding deleted or
 *   dropped records.
 * @throws `Error` if a required migration strategy is missing.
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
