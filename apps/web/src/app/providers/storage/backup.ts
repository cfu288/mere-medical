/* eslint-disable @typescript-eslint/no-explicit-any */
import { createRxSchema, defaultHashSha256, type RxDatabase } from 'rxdb';
import { copyInto } from './copyInto';
import {
  migrateDocument,
  primaryOf,
  streamLegacy,
  type CollectionSpec,
  type LegacySource,
} from './legacy/reader';
import hashVersions from './schemaHashVersions.json';

/**
 * Backups are RxDB JSON dumps. A dump names each collection's schema by a
 * hash, not a version, so a backup made before a schema change cannot be
 * imported as it is. `schemaHashVersions.json` maps every hash a released
 * schema ever had (computed with the hash function of the release that
 * wrote it) to its version; documents then go through the same migration
 * strategies as stored data. Add an entry when a schema version ships.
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

export type PreparedBackup = Record<string, any[]>;

/**
 * Checks a whole backup and migrates its documents in memory.
 * Collections Mere no longer has are skipped.
 * @throws UnknownBackupError, NotABackupError before the caller has changed anything
 */
export async function prepareBackup(
  dump: any,
  specs: Record<string, CollectionSpec>,
): Promise<PreparedBackup> {
  const table = hashVersions as Record<string, Record<string, number>>;
  const prepared: PreparedBackup = {};
  // A file that is not a backup must not pass as an empty one: importing replaces every record.
  if (!Array.isArray(dump?.collections)) throw new NotABackupError();
  for (const collection of dump.collections) {
    const spec = specs[collection?.name];
    if (!spec) continue;
    if (!Array.isArray(collection.docs)) throw new NotABackupError();
    // Only this app's own export of pre-upgrade data may name versions directly; a dump proves them by hash.
    let version: number | undefined =
      dump.format === LEGACY_EXPORT_FORMAT &&
      Number.isInteger(collection.schemaVersion)
        ? collection.schemaVersion
        : table[collection.name]?.[collection.schemaHash];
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

function* batchesOf(prepared: PreparedBackup, size = 500) {
  for (const [collection, docs] of Object.entries(prepared)) {
    for (let i = 0; i < docs.length; i += size)
      yield { collection, docs: docs.slice(i, i + size) };
  }
}

/** Inserts a prepared backup into an empty database, verified. */
export function writeBackup(
  db: RxDatabase<any>,
  prepared: PreparedBackup,
): Promise<number> {
  return copyInto(db, batchesOf(prepared));
}

/**
 * Replaces the records of a database with a prepared backup without ever
 * emptying it: first every backup document is written over what is there
 * and verified, and only then the documents the backup does not contain are
 * removed. A failure or crash on the way removes no record; the ones already
 * written over are in the backup's version.
 * @returns the number of documents written
 */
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
    for (let i = 0; i < extra.length; i += 500) {
      await collection.bulkRemove(
        extra.slice(i, i + 500).map((doc: any) => doc.primary),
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

/**
 * The pre-upgrade data as a backup file this version can import. For the
 * recovery screen: it works without a database of the current format.
 * @throws LegacyPasswordError
 */
export async function exportLegacyBackup(
  source: LegacySource,
  specs: Record<string, CollectionSpec>,
): Promise<Blob> {
  const stream = await streamLegacy(source, specs);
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
