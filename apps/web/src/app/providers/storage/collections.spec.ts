import { addRxPlugin, createRxDatabase } from 'rxdb';
import { RxDBMigrationSchemaPlugin } from 'rxdb/plugins/migration-schema';
import { getRxStorageMemory } from 'rxdb/plugins/storage-memory';
import { wrappedValidateAjvStorage } from 'rxdb/plugins/validate-ajv';
import demoData from '../../../assets/demo.json';
import { prepareBackup } from './backup';
import { databaseCollections } from './collections';
import type { CollectionSpec } from './legacy/reader';

addRxPlugin(RxDBMigrationSchemaPlugin);

describe('collection schemas', () => {
  // Development builds validate every write, so a field the schema does not declare fails there only.
  it('accept every record of the demo data', async () => {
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
      expect(result.error.map((e) => JSON.stringify(e).slice(0, 300))).toEqual(
        [],
      );
    }
    await db.close();
  });
});
