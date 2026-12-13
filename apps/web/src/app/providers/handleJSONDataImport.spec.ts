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

  it('replaces the records: what the backup lacks is gone, what it has is its version', async () => {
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

  it('keeps every earlier record when writing the backup fails part way', async () => {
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

  it('changes nothing when the backup comes from an unknown version', async () => {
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
