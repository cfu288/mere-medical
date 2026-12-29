/* eslint-disable @typescript-eslint/no-explicit-any */
// RxDB only runs migrations when it opens a database; backups and RxDB 13
// databases are read directly without RxDB.

import type { CollectionSpec } from './collections';

// Strategies run here without the second collection argument that RxDB passes,
// so a strategy must not use it.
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
 * Migrates `docs` from schema `from` to `spec.schema.version`, dropping deleted
 * records, RxDB metadata fields, and duplicate primary keys. Pass the newest
 * schema version first when sharing `seenKeys` across versions, because only
 * the first document for each key is kept.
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
