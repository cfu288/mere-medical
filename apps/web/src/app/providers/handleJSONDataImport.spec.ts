import { RxDatabase } from 'rxdb';
import { DatabaseCollections } from './DatabaseCollections';
import { handleJSONDataImport } from './RxDbProvider';
import { installFakeBrowserStorage } from '../../test-utils/fakeBrowserStorage';
import { copyInto } from '../../storage/copyInto';
import { closeDatabase } from '../../storage/database';
import { openAppDatabase } from '../../storage/openDatabase';
import demoData from '../../assets/demo.json';

jest.mock('../../storage/copyInto', () => {
  const actual = jest.requireActual('../../storage/copyInto');
  return { ...actual, copyInto: jest.fn(actual.copyInto) };
});

function withRemovedCollection() {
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
    installFakeBrowserStorage();
    db = await openAppDatabase({ mode: 'plain' });
  });

  afterEach(async () => {
    await closeDatabase(db);
    jest.restoreAllMocks();
  });

  /**
   * The app reloads after an import, so open the database again.
   */
  async function reopen() {
    await closeDatabase(db);
    db = await openAppDatabase({ mode: 'plain' });
  }

  it('imports backups that contain removed collections', async () => {
    await expect(
      handleJSONDataImport(JSON.stringify(withRemovedCollection()), db),
    ).resolves.toMatch(/successfully imported/);
    await reopen();

    const user = await db.user_documents.findOne().exec();
    expect(user).toBeTruthy();
  });

  it('when a backup is imported over existing data, then only the records in the backup remain', async () => {
    await db.user_preferences.insert({
      id: 'extra-user',
      user_id: 'extra-user',
      use_proxy: true,
    });

    await handleJSONDataImport(JSON.stringify(demoData), db);
    await reopen();

    expect(await db.user_preferences.findOne('extra-user').exec()).toBeNull();
    expect(await db.user_documents.count().exec()).toBe(1);
  });

  it('if writing a backup fails mid-import, an error is thrown and existing records are kept', async () => {
    await db.user_preferences.insert({
      id: 'user-a',
      user_id: 'user-a',
      use_proxy: true,
    });
    jest.mocked(copyInto).mockRejectedValueOnce(new Error('disk is full'));
    jest.spyOn(console, 'error').mockImplementation(() => undefined);

    await expect(
      handleJSONDataImport(JSON.stringify(demoData), db),
    ).rejects.toThrow(/error importing/);
    await reopen();

    expect(await db.user_preferences.findOne('user-a').exec()).toBeTruthy();
    expect(await db.user_documents.count().exec()).toBe(0);
  });

  it('if a backup has a record that queries cannot find, then an error is thrown and existing records are kept', async () => {
    await db.user_preferences.insert({
      id: 'user-a',
      user_id: 'user-a',
      use_proxy: true,
    });
    const backup = {
      collections: [
        {
          name: 'connection_documents',
          schemaVersion: 6,
          docs: [{ id: 'connection-without-user', source: 'epic' }],
        },
      ],
    };
    jest.spyOn(console, 'error').mockImplementation(() => undefined);

    await expect(
      handleJSONDataImport(JSON.stringify(backup), db),
    ).rejects.toThrow(/queries find 0 of the 1 copied/);
    await reopen();

    expect(await db.user_preferences.findOne('user-a').exec()).toBeTruthy();
  });

  it('if a backup uses an unknown schema version, a version error is thrown and existing records are kept', async () => {
    await db.user_preferences.insert({
      id: 'user-a',
      user_id: 'user-a',
      use_proxy: true,
    });
    const unknown = JSON.parse(JSON.stringify(demoData));
    unknown.collections[0].schemaHash = 'not-a-known-hash';
    jest.spyOn(console, 'error').mockImplementation(() => undefined);

    await expect(
      handleJSONDataImport(JSON.stringify(unknown), db),
    ).rejects.toThrow(/version of Mere this version does not know/);

    expect(await db.user_preferences.findOne('user-a').exec()).toBeTruthy();
  });
});
