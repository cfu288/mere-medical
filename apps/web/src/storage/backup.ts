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
  streamLegacy,
  type CollectionSpec,
} from './legacy/reader';
import hashVersions from './schemaHashVersions.json';
import type { Access } from './storageState';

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

const LEGACY_EXPORT_FORMAT = 'mere-records-before-update';
const BATCH_SIZE = 500;

export type PreparedBackup = Record<string, any[]>;

export async function prepareBackup(
  dump: any,
  specs: Record<string, CollectionSpec>,
): Promise<PreparedBackup> {
  const versionsByHash = hashVersions as Record<string, Record<string, number>>;
  const prepared: PreparedBackup = {};
  if (!Array.isArray(dump?.collections)) throw new NotABackupError();
  for (const collection of dump.collections) {
    const spec = specs[collection?.name];
    if (!spec) continue;
    if (!Array.isArray(collection.docs)) throw new NotABackupError();
    let version: number | undefined =
      dump.format === LEGACY_EXPORT_FORMAT &&
      Number.isInteger(collection.schemaVersion)
        ? collection.schemaVersion
        : versionsByHash[collection.name]?.[collection.schemaHash];
    if (version === undefined) {
      const current = await createRxSchema(
        spec.schema as any,
        defaultHashSha256,
      ).hash;
      if (collection.schemaHash === current) version = spec.schema.version;
    }
    if (version === undefined || version < 0 || version > spec.schema.version) {
      throw new UnknownBackupError(collection.name);
    }
    const byKey = new Map<string, any>();
    for (const doc of collection.docs) {
      if (doc._deleted) continue;
      const migrated = await migrateDocument(spec, version, doc);
      if (!migrated) continue;
      const key = primaryOf(spec.schema, migrated);
      if (!byKey.has(key)) byKey.set(key, migrated);
    }
    prepared[collection.name] = [...byKey.values()];
  }
  if (!Object.keys(prepared).length) throw new NotABackupError();
  return prepared;
}

function* batchesOf(prepared: PreparedBackup, size = BATCH_SIZE) {
  for (const [collection, docs] of Object.entries(prepared)) {
    for (let i = 0; i < docs.length; i += size)
      yield { collection, docs: docs.slice(i, i + size) };
  }
}

export function writeBackup(
  db: RxDatabase<any>,
  prepared: PreparedBackup,
): Promise<number> {
  return copyInto(db, batchesOf(prepared));
}

/** Upserts backup docs before removing extras so a mid-import failure never empties the DB. */
export async function replaceWithBackup(
  db: RxDatabase<any>,
  prepared: PreparedBackup,
  specs: Record<string, CollectionSpec>,
): Promise<number> {
  const written = await copyInto(db, batchesOf(prepared), undefined, {
    replaceExisting: true,
  });
  for (const [name, collection] of Object.entries<any>(db.collections)) {
    const keep = new Set(
      (prepared[name] ?? []).map((doc) => primaryOf(specs[name].schema, doc)),
    );
    const extra = (await collection.find().exec()).filter(
      (doc: any) => !keep.has(doc.primary),
    );
    for (let i = 0; i < extra.length; i += BATCH_SIZE) {
      await collection.bulkRemove(
        extra.slice(i, i + BATCH_SIZE).map((doc: any) => doc.primary),
      );
    }
    const count = await collection.count().exec();
    if (count !== keep.size) {
      throw new Error(
        `${name} holds ${count} records after importing ${keep.size}`,
      );
    }
  }
  return written;
}

export async function exportLegacyBackup(
  access: Access,
  specs: Record<string, CollectionSpec>,
): Promise<Blob> {
  const stream = await streamLegacy(access, specs);
  const collections = new Map<string, any[]>();
  for await (const { collection, docs } of stream.batches) {
    collections.set(collection, [
      ...(collections.get(collection) ?? []),
      ...docs,
    ]);
  }
  const dump = {
    format: LEGACY_EXPORT_FORMAT,
    collections: [...collections].map(([name, docs]) => ({
      name,
      schemaVersion: specs[name].schema.version,
      docs,
    })),
  };
  return new Blob([JSON.stringify(dump)], { type: 'application/json' });
}
