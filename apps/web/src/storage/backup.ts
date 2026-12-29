/* eslint-disable @typescript-eslint/no-explicit-any */

import type { RxDatabase, RxDumpCollectionAny, RxDumpDatabaseAny } from 'rxdb';
import type { CollectionSpec } from './collections';
import { copyInto, splitIntoBatches } from './copyInto';
import { migrateDocuments } from './migrateDocuments';
import { streamRxDb13Records } from './rxDb13/reader';
import hashVersions from './schemaHashVersions.json';
import type { DatabaseCredentials } from './storageState';

export class UnknownBackupError extends Error {
  constructor(collection: string) {
    super(
      `this backup's ${collection} come from a version of Mere this version does not know`,
    );
    this.name = 'UnknownBackupError';
  }
}

export class NotABackupError extends Error {
  constructor() {
    super('this file is not a Mere backup');
    this.name = 'NotABackupError';
  }
}

export type BackupRecords = Record<string, any[]>;

/**
 * Parses a backup dump, skipping unknown collections and migrating records to
 * the current schemas. Throws `NotABackupError` if the dump is invalid or
 * empty, or `UnknownBackupError` if a collection has an unknown schema version.
 */
export async function readBackup(
  dump: any,
  specs: Record<string, CollectionSpec>,
): Promise<BackupRecords> {
  const versionsByHash = hashVersions as Record<string, Record<string, number>>;
  const records: BackupRecords = {};
  if (!Array.isArray(dump?.collections)) {
    throw new NotABackupError();
  }
  for (const collection of dump.collections) {
    const spec = specs[collection?.name];
    if (!spec) {
      continue;
    }
    if (!Array.isArray(collection.docs)) {
      throw new NotABackupError();
    }
    // Backups made with RxDB 13 name the schema only by its hash.
    const version: unknown =
      collection.schemaVersion ??
      versionsByHash[collection.name]?.[collection.schemaHash];
    if (
      !Number.isInteger(version) ||
      (version as number) < 0 ||
      (version as number) > spec.schema.version
    ) {
      throw new UnknownBackupError(collection.name);
    }
    records[collection.name] = await migrateDocuments(
      spec,
      version as number,
      collection.docs,
      new Set(),
    );
  }
  const isEmpty = Object.values(records).every((docs) => !docs.length);
  if (isEmpty) {
    throw new NotABackupError();
  }
  return records;
}

function* batchesOf(records: BackupRecords) {
  for (const [collection, docs] of Object.entries(records)) {
    for (const batch of splitIntoBatches(docs)) {
      yield { collection, docs: batch };
    }
  }
}

/**
 * Copies `records` into an empty `db`, checks every written record, and
 * returns the number of copied records. Partial writes stay if it throws, so
 * the caller must delete `db` on failure.
 */
export function copyBackupInto(
  db: RxDatabase<any>,
  records: BackupRecords,
): Promise<number> {
  return copyInto(db, batchesOf(records));
}

function rxDb13SchemaHash(collection: string, version: number) {
  const versions = (hashVersions as Record<string, Record<string, number>>)[
    collection
  ];
  return Object.keys(versions ?? {}).find((hash) => versions[hash] === version);
}

/**
 * Exports the database with RxDB 13 schema hashes where known so the old
 * release can import them on rollback.
 */
export async function exportBackup(
  db: RxDatabase<any>,
): Promise<RxDumpDatabaseAny<any>> {
  const dump = await db.exportJSON();
  return {
    ...dump,
    collections: dump.collections.map(
      (collection: RxDumpCollectionAny<any>) => {
        const schemaVersion = db.collections[collection.name].schema.version;
        return {
          ...collection,
          schemaVersion,
          // The RxDB 13 release deletes its records before it rejects a backup
          // with an unknown hash.
          schemaHash:
            rxDb13SchemaHash(collection.name, schemaVersion) ??
            collection.schemaHash,
        };
      },
    ),
  };
}

/**
 * Exports pre-update RxDB 13 records, migrated to the current schemas, as an
 * unencrypted JSON blob for recovery if the update fails or from Settings
 * after an update.
 */
export async function exportRxDb13Backup(
  credentials: DatabaseCredentials,
  specs: Record<string, CollectionSpec>,
): Promise<Blob> {
  const stream = await streamRxDb13Records(credentials, specs);
  const collections = new Map<string, any[]>();
  for await (const { collection, docs } of stream) {
    const exportedDocs = collections.get(collection) ?? [];
    exportedDocs.push(...docs);
    collections.set(collection, exportedDocs);
  }
  if (!collections.size) {
    throw new Error('there are no records from before the update to export');
  }
  const dump = {
    collections: [...collections].map(([name, docs]) => ({
      name,
      schemaVersion: specs[name].schema.version,
      schemaHash: rxDb13SchemaHash(name, specs[name].schema.version),
      docs,
    })),
  };
  return new Blob([JSON.stringify(dump)], { type: 'application/json' });
}
