/* eslint-disable @typescript-eslint/no-explicit-any */
// Reads the backup files that people export from Mere, including those from
// earlier versions. Brings their records up to the current schemas and writes
// them to a database. Also exports the records of the previous release when an
// update cannot copy them.

import { createRxSchema, defaultHashSha256, type RxDatabase } from 'rxdb';
import { copyInto } from './copyInto';
import {
  migrateDocument,
  primaryOf,
  streamRxDb13Records,
  type CollectionSpec,
} from './rxDb13/reader';
import hashVersions from './schemaHashVersions.json';
import type { DatabaseCredentials } from './storageState';

/**
 * Signals that a backup came from a schema this version of Mere does not
 * know. RxDB backups name schemas by hash, so Mere looks them up in
 * schemaHashVersions.json to pick migrations; add every shipped hash there.
 */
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

const RXDB13_EXPORT_FORMAT = 'mere-records-before-update';
const BATCH_SIZE = 500;

export type BackupRecords = Record<string, any[]>;

export async function readBackup(
  dump: any,
  specs: Record<string, CollectionSpec>,
): Promise<BackupRecords> {
  const versionsByHash = hashVersions as Record<string, Record<string, number>>;
  const records: BackupRecords = {};
  if (!Array.isArray(dump?.collections)) throw new NotABackupError();
  for (const collection of dump.collections) {
    const spec = specs[collection?.name];
    if (!spec) continue;
    if (!Array.isArray(collection.docs)) throw new NotABackupError();
    let version: number | undefined =
      dump.format === RXDB13_EXPORT_FORMAT &&
      Number.isInteger(collection.schemaVersion)
        ? collection.schemaVersion
        : versionsByHash[collection.name]?.[collection.schemaHash];
    if (version === undefined) {
      const currentSchemaHash = await createRxSchema(
        spec.schema as any,
        defaultHashSha256,
      ).hash;
      if (collection.schemaHash === currentSchemaHash)
        version = spec.schema.version;
    }
    if (version === undefined || version < 0 || version > spec.schema.version) {
      throw new UnknownBackupError(collection.name);
    }
    const docsByKey = new Map<string, any>();
    for (const doc of collection.docs) {
      if (doc._deleted) continue;
      const migrated = await migrateDocument(spec, version, doc);
      if (!migrated) continue;
      const key = primaryOf(spec.schema, migrated);
      if (!docsByKey.has(key)) docsByKey.set(key, migrated);
    }
    records[collection.name] = [...docsByKey.values()];
  }
  if (!Object.keys(records).length) throw new NotABackupError();
  return records;
}

function* batchesOf(records: BackupRecords, size = BATCH_SIZE) {
  for (const [collection, docs] of Object.entries(records)) {
    for (let i = 0; i < docs.length; i += size)
      yield { collection, docs: docs.slice(i, i + size) };
  }
}

export function copyBackupInto(
  db: RxDatabase<any>,
  records: BackupRecords,
): Promise<number> {
  return copyInto(db, batchesOf(records));
}

/** Upserts backup docs before removing extras so a mid-import failure never empties the DB. */
export async function replaceRecordsInPlace(
  db: RxDatabase<any>,
  records: BackupRecords,
  specs: Record<string, CollectionSpec>,
): Promise<number> {
  const copiedCount = await copyInto(db, batchesOf(records), undefined, {
    replaceExisting: true,
  });
  for (const [name, collection] of Object.entries<any>(db.collections)) {
    const backupKeys = new Set(
      (records[name] ?? []).map((doc) => primaryOf(specs[name].schema, doc)),
    );
    const docsNotInBackup = (await collection.find().exec()).filter(
      (doc: any) => !backupKeys.has(doc.primary),
    );
    for (let i = 0; i < docsNotInBackup.length; i += BATCH_SIZE) {
      await collection.bulkRemove(
        docsNotInBackup.slice(i, i + BATCH_SIZE).map((doc: any) => doc.primary),
      );
    }
    const count = await collection.count().exec();
    if (count !== backupKeys.size) {
      throw new Error(
        `${name} holds ${count} records after importing ${backupKeys.size}`,
      );
    }
  }
  return copiedCount;
}

export async function exportRxDb13Backup(
  credentials: DatabaseCredentials,
  specs: Record<string, CollectionSpec>,
): Promise<Blob> {
  const stream = await streamRxDb13Records(credentials, specs);
  const collections = new Map<string, any[]>();
  for await (const { collection, docs } of stream.batches) {
    collections.set(collection, [
      ...(collections.get(collection) ?? []),
      ...docs,
    ]);
  }
  const dump = {
    format: RXDB13_EXPORT_FORMAT,
    collections: [...collections].map(([name, docs]) => ({
      name,
      schemaVersion: specs[name].schema.version,
      docs,
    })),
  };
  return new Blob([JSON.stringify(dump)], { type: 'application/json' });
}
