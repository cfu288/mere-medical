import { RxDatabase } from 'rxdb';
import { DatabaseCollections } from './DatabaseCollections';
import { handleJSONDataImport } from './RxDbProvider';
import {
  createTestDatabase,
  cleanupTestDatabase,
} from '../../test-utils/createTestDatabase';
import demoData from '../../assets/demo.json';

function withLegacyCollection() {
  const dump = JSON.parse(JSON.stringify(demoData));
  dump.collections.push({
    name: 'uspstf_recommendation_documents',
    schemaHash: '9c2ct5',
    docs: [],
  });
  return dump;
}

describe('handleJSONDataImport', () => {
  let db: RxDatabase<DatabaseCollections>;

  beforeEach(async () => {
    db = await createTestDatabase();
  });

  afterEach(async () => {
    await cleanupTestDatabase(db);
  });

  it('imports backups that contain removed collections', async () => {
    await expect(
      handleJSONDataImport(JSON.stringify(withLegacyCollection()), db),
    ).resolves.toMatch(/successfully imported/);

    const user = await db.user_documents.findOne().exec();
    expect(user).toBeTruthy();
  });

  it('when a backup is imported over existing data, records are overwritten and extra records are deleted', async () => {
    await handleJSONDataImport(JSON.stringify(demoData), db);
    const user = await db.user_documents.findOne().exec();
    const original = user?.first_name;
    await user?.incrementalPatch({ first_name: 'Changed' });
    await db.user_documents.insert({
      ...user?.toMutableJSON(),
      id: 'extra-user',
    } as never);

    await handleJSONDataImport(JSON.stringify(demoData), db);

    expect(await db.user_documents.count().exec()).toBe(1);
    expect((await db.user_documents.findOne().exec())?.first_name).toBe(
      original,
    );
  });

  it('if writing a backup fails mid-import, an error is thrown and existing records are kept', async () => {
    await handleJSONDataImport(JSON.stringify(demoData), db);
    const before = await db.clinical_documents.count().exec();
    jest
      .spyOn(db.clinical_documents, 'bulkUpsert')
      .mockRejectedValue(new Error('QuotaExceededError'));
    jest.spyOn(console, 'error').mockImplementation(() => undefined);

    await expect(
      handleJSONDataImport(JSON.stringify(demoData), db),
    ).rejects.toThrow(/error importing/);

    expect(await db.clinical_documents.count().exec()).toBe(before);
    jest.restoreAllMocks();
  });

  it('if a backup uses an unknown schema version, a version error is thrown and existing records are kept', async () => {
    await handleJSONDataImport(JSON.stringify(demoData), db);
    const before = await db.clinical_documents.count().exec();
    const unknown = JSON.parse(JSON.stringify(demoData));
    unknown.collections[0].schemaHash = 'not-a-known-hash';

    await expect(
      handleJSONDataImport(JSON.stringify(unknown), db),
    ).rejects.toThrow(/version of Mere this version does not know/);

    expect(await db.clinical_documents.count().exec()).toBe(before);
  });
});
