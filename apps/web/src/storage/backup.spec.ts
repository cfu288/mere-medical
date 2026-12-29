import { installFakeBrowserStorage } from '../test-utils/fakeBrowserStorage';
import { rxDb13PlainCollection } from '../test-utils/rxDb13StorageFixtures';
import {
  exportBackup,
  exportRxDb13Backup,
  NotABackupError,
  readBackup,
  UnknownBackupError,
} from './backup';
import { closeDatabase, openDatabaseInSlot } from './database';
import hashVersions from './schemaHashVersions.json';
import { databaseCollections, type CollectionSpec } from './collections';
import {
  cleanupTestDatabase,
  createTestDatabase,
} from '../test-utils/createTestDatabase';

type Doc = Record<string, unknown>;

const specs: Record<string, CollectionSpec> = {
  user_documents: {
    schema: {
      version: 2,
      primaryKey: 'id',
      type: 'object',
      properties: { id: { type: 'string', maxLength: 100 } },
      required: ['id'],
    } as CollectionSpec['schema'],
    migrationStrategies: {
      1: (doc: Doc) => ({ ...doc, one: true }),
      2: (doc: Doc) => ({ ...doc, two: true }),
    },
  },
};
const hashOfVersion = (version: number) =>
  Object.entries(hashVersions.user_documents).find(
    ([, v]) => v === version,
  )?.[0];

describe('backups', () => {
  it('if a backup has a schema hash for version 1, then readBackup migrates the collection to version 2', async () => {
    const records = await readBackup(
      {
        collections: [
          {
            name: 'user_documents',
            schemaHash: hashOfVersion(1),
            docs: [{ id: 'a', _rev: '1-x' }],
          },
          {
            name: 'vector_storage',
            schemaHash: 'whatever',
            docs: [{ id: 'gone' }],
          },
        ],
      },
      specs,
    );

    expect(records).toEqual({ user_documents: [{ id: 'a', two: true }] });
  });

  it('if a backup has an unknown schema hash, then UnknownBackupError is thrown', async () => {
    await expect(
      readBackup(
        {
          collections: [
            { name: 'user_documents', schemaHash: 'unknown', docs: [] },
          ],
        },
        specs,
      ),
    ).rejects.toBeInstanceOf(UnknownBackupError);
  });

  it.each([
    null,
    {},
    [],
    { collections: 'x' },
    { collections: [] },
    { collections: [{ name: 'user_documents' }] },
    { collections: [{ name: 'vector_storage', docs: [] }] },
  ])(
    'if readBackup receives %j instead of a backup, then NotABackupError is thrown',
    async (file) => {
      await expect(readBackup(file, specs)).rejects.toBeInstanceOf(
        NotABackupError,
      );
    },
  );

  it('if a backup names a schema version newer than this app, then UnknownBackupError is thrown', async () => {
    await expect(
      readBackup(
        {
          collections: [{ name: 'user_documents', schemaVersion: 3, docs: [] }],
        },
        specs,
      ),
    ).rejects.toBeInstanceOf(UnknownBackupError);
  });

  it('if an RxDB 13 database is exported as a backup, then the exported records are migrated and can be read back', async () => {
    installFakeBrowserStorage();
    await rxDb13PlainCollection('user_documents', 1, [{ id: 'a' }]);

    const blob = await exportRxDb13Backup({ mode: 'plain' }, specs);
    const text = await new Promise<string>((resolve) => {
      const reader = new FileReader();
      reader.onload = () => resolve(reader.result as string);
      reader.readAsText(blob);
    });
    const records = await readBackup(JSON.parse(text), specs);

    expect(records).toEqual({ user_documents: [{ id: 'a', two: true }] });
  });

  it('when a user exports a backup from this version, then readBackup returns the same records', async () => {
    const db = await createTestDatabase();
    await db.user_preferences.insert({
      id: 'user-a',
      user_id: 'user-a',
      use_proxy: true,
    });

    const file = JSON.parse(JSON.stringify(await exportBackup(db)));
    await cleanupTestDatabase(db);

    expect(
      (await readBackup(file, databaseCollections))['user_preferences'],
    ).toEqual([{ id: 'user-a', user_id: 'user-a', use_proxy: true }]);
  });

  it('if a clinical record has no date, then the record still appears in queries and in an exported backup', async () => {
    installFakeBrowserStorage();
    const db: any = await openDatabaseInSlot(0, { mode: 'plain' });
    await db.clinical_documents.insert({
      user_id: 'user-a',
      connection_record_id: 'connection-a',
      data_record: { raw: {}, format: 'FHIR.R4', content_type: 'text' },
      metadata: { id: 'no-date' },
    });

    const found = await db.clinical_documents.find().exec();
    const { collections } = await exportBackup(db);
    await closeDatabase(db);

    expect(found.map(({ metadata }: any) => metadata.id)).toEqual(['no-date']);
    expect(
      collections
        .find(({ name }: any) => name === 'clinical_documents')
        ?.docs.map(({ metadata }: any) => metadata.id),
    ).toEqual(['no-date']);
  });

  it('when a user exports a backup, then each schema hash is the one the RxDB 13 release expects', async () => {
    const db = await createTestDatabase();

    const { collections } = await exportBackup(db);
    await cleanupTestDatabase(db);

    expect(
      collections.map(({ name, schemaHash }: any) => [name, schemaHash]).sort(),
    ).toEqual([
      ['clinical_documents', 'aycm5'],
      ['connection_documents', 'wvpsr9'],
      ['instance_config', 'd2ruq3'],
      ['summary_page_preferences', 'z0zi96'],
      ['user_documents', 'xiz8iw'],
      ['user_preferences', 'o01fwr'],
    ]);
  });
});
