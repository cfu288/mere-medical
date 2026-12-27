import { addRxPlugin, createRxDatabase } from 'rxdb';
import { RxDBMigrationSchemaPlugin } from 'rxdb/plugins/migration-schema';
import { getRxStorageMemory } from 'rxdb/plugins/storage-memory';
import { wrappedValidateAjvStorage } from 'rxdb/plugins/validate-ajv';
import demoData from '../assets/demo.json';
import { prepareBackup } from './backup';
import { databaseCollections } from './collections';
import type { CollectionSpec } from './legacy/reader';

addRxPlugin(RxDBMigrationSchemaPlugin);

describe('collection schemas', () => {
  // Mere enables RxDB's AJV write validation only in development builds, so these
  // specs wrap storage explicitly to catch schema errors that other tests skip.
  it('when prepared demo data is bulk-inserted with AJV validation, every record is accepted without errors', async () => {
    const db = await createRxDatabase({
      name: `schemas${Math.random().toString(36).slice(2)}`,
      storage: wrappedValidateAjvStorage({ storage: getRxStorageMemory() }),
    });
    await db.addCollections(databaseCollections as never);
    const prepared = await prepareBackup(
      demoData,
      databaseCollections as unknown as Record<string, CollectionSpec>,
    );

    for (const [name, docs] of Object.entries(prepared)) {
      const result = await db.collections[name].bulkInsert(docs);
      expect(
        result.error.map((error) => JSON.stringify(error).slice(0, 300)),
      ).toEqual([]);
    }
    await db.close();
  });

  it('if a connection document that has not synced yet is inserted, then the insert succeeds without schema errors', async () => {
    const db = await createRxDatabase({
      name: `schemas${Math.random().toString(36).slice(2)}`,
      storage: wrappedValidateAjvStorage({ storage: getRxStorageMemory() }),
    });
    await db.addCollections(databaseCollections as never);

    await db.collections['connection_documents'].insert({
      id: '7d9f3b1e-0c5a-4f0e-9b5e-0a1b2c3d4e5f',
      user_id: 'u1',
      source: 'nextgen',
      location: 'https://fhir.example.com/r4',
      name: 'NextGen Enterprise',
      access_token: 'token',
      expires_at: 1,
    });

    await db.close();
  });
});
