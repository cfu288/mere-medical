import { addRxPlugin, createRxDatabase, RxCollection, RxDatabase } from 'rxdb';
import { RxDBUpdatePlugin } from 'rxdb/plugins/update';
import { RxDBMigrationSchemaPlugin } from 'rxdb/plugins/migration-schema';
import { RxDBJsonDumpPlugin } from 'rxdb/plugins/json-dump';
import { RxDBQueryBuilderPlugin } from 'rxdb/plugins/query-builder';
import { getRxStorageMemory } from 'rxdb/plugins/storage-memory';
import { readBackup, copyBackupInto } from '../storage/backup';
import { DatabaseCollections } from '../app/providers/DatabaseCollections';
import { databaseCollections } from '../storage/collections';
import { RxDBRerunFailedQueryPlugin } from '../app/providers/RxDBRerunFailedQueryPlugin';

// Add required plugins for testing
addRxPlugin(RxDBUpdatePlugin);
addRxPlugin(RxDBMigrationSchemaPlugin);
addRxPlugin(RxDBJsonDumpPlugin);
addRxPlugin(RxDBQueryBuilderPlugin);
addRxPlugin(RxDBRerunFailedQueryPlugin);

/**
 * Creates an in-memory RxDB database for testing purposes.
 * Each test gets a unique database instance that runs entirely in memory.
 */
export async function createTestDatabase(): Promise<
  RxDatabase<DatabaseCollections>
> {
  // Create a unique database name for each test to ensure isolation
  const dbName = `test-db-${Date.now()}-${Math.random().toString(36).substring(7)}`;

  const db = await createRxDatabase<DatabaseCollections>({
    name: dbName,
    storage: getRxStorageMemory(),
    multiInstance: false, // Tests don't need multi-instance support
  });

  await db.addCollections<DatabaseCollections>(databaseCollections);

  return db;
}

/**
 * Seeds `db` with the bundled demo data, migrating records to the current
 * schemas before inserting them. `db` must be empty.
 *
 * @param db Empty test database to populate with demo records.
 */
export async function seedTestDatabase(
  db: RxDatabase<DatabaseCollections>,
): Promise<void> {
  const { default: demoData } = await import('../assets/demo.json');
  const backup = await readBackup(demoData, databaseCollections);
  await copyBackupInto(db, backup);
}

/**
 * Closes the test database. Call this in `afterEach()` to prevent memory
 * leaks.
 *
 * @param db Test database created for the current test.
 */
export async function cleanupTestDatabase(
  db: RxDatabase<DatabaseCollections>,
): Promise<void> {
  await db.close();
}

/**
 * Reads every document stored in a collection as plain records.
 *
 * @param collection `RxCollection<T>`.
 * @returns `Promise<T[]>`.
 *
 * @example
 * expect(await storedDocuments(db.user_preferences)).toEqual([{ id: 'user-a', user_id: 'user-a', use_proxy: false }]);
 */
export async function storedDocuments<T>(
  collection: RxCollection<T>,
): Promise<T[]> {
  const docs = await collection.find().exec();
  return docs.map((doc) => doc.toMutableJSON() as T);
}
