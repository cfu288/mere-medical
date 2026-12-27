/* eslint-disable @typescript-eslint/no-explicit-any */
// A backup file can come from an older version of Mere, so its records must be
// brought up to date before they are saved. This file does that. It also
// saves RxDB 13 records as a backup, so a user whose update failed can still
// get them.

import type { RxDatabase } from 'rxdb';
import type { CollectionSpec } from './collections';
import { copyInto } from './copyInto';
import { migrateDocuments } from './migrateDocuments';
import { streamRxDb13Records } from './rxDb13/reader';
import hashVersions from './schemaHashVersions.json';
import type { DatabaseCredentials } from './storageState';

export class UnknownBackupError extends Error {
  constructor(public readonly collection: string) {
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

const BATCH_SIZE = 500;

export type BackupRecords = Record<string, any[]>;

/**
 * Checks a backup file and brings its records up to date without saving
 * anything, so a bad file is rejected before the user's current records are
 * replaced. Throws if the file is not a Mere backup or comes from an unknown
 * version.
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
  if (!Object.keys(records).length) {
    throw new NotABackupError();
  }
  return records;
}

function* batchesOf(records: BackupRecords, size = BATCH_SIZE) {
  for (const [collection, docs] of Object.entries(records)) {
    for (let i = 0; i < docs.length; i += size) {
      yield { collection, docs: docs.slice(i, i + size) };
    }
  }
}

/**
 * Writes the records from `readBackup` into an empty database. Throws if any
 * record is missing or differs after writing, so Mere does not replace the
 * user's records with an incomplete import.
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
 * Returns all records as an object in the backup file format, ready for
 * `JSON.stringify`. The RxDB 13 release can import it too, in case the user
 * goes back to it.
 */
export async function exportBackup(db: RxDatabase<any>) {
  const dump = await db.exportJSON();
  return {
    ...dump,
    collections: dump.collections.map((collection: any) => {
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
    }),
  };
}

/**
 * Turns the RxDB 13 records on the device into a backup file, so a user can
 * still get records that the update did not copy. The file is not encrypted,
 * even if the records were.
 */
export async function exportRxDb13Backup(
  credentials: DatabaseCredentials,
  specs: Record<string, CollectionSpec>,
): Promise<Blob> {
  const stream = await streamRxDb13Records(credentials, specs);
  const collections = new Map<string, any[]>();
  for await (const { collection, docs } of stream.batches) {
    const exportedDocs = collections.get(collection) ?? [];
    exportedDocs.push(...docs);
    collections.set(collection, exportedDocs);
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
