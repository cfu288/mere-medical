import { installFakeBrowserStorage } from '../../../test-utils/fakeBrowserStorage';
import { legacyPlainCollection } from '../../../test-utils/legacyStorageFixtures';
import {
  exportLegacyBackup,
  NotABackupError,
  prepareBackup,
  UnknownBackupError,
} from './backup';
import hashVersions from './schemaHashVersions.json';
import type { CollectionSpec } from './legacy/reader';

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
  it('migrates a collection from the version its schema hash names', async () => {
    const prepared = await prepareBackup(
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

    expect(prepared).toEqual({ user_documents: [{ id: 'a', two: true }] });
  });

  it('refuses a backup with a schema it does not know', async () => {
    await expect(
      prepareBackup(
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
    'refuses %j, which is not a backup, instead of importing nothing',
    async (file) => {
      await expect(prepareBackup(file, specs)).rejects.toBeInstanceOf(
        NotABackupError,
      );
    },
  );

  it("does not take a version on a file's word: only a known schema hash proves it", async () => {
    await expect(
      prepareBackup(
        {
          collections: [{ name: 'user_documents', schemaVersion: 2, docs: [] }],
        },
        specs,
      ),
    ).rejects.toBeInstanceOf(UnknownBackupError);
  });

  it('refuses a version this release does not have, even in its own export format', async () => {
    await expect(
      prepareBackup(
        {
          format: 'mere-records-before-update',
          collections: [{ name: 'user_documents', schemaVersion: 3, docs: [] }],
        },
        specs,
      ),
    ).rejects.toBeInstanceOf(UnknownBackupError);
  });

  it('maps no hash to two versions', () => {
    for (const hashes of Object.values(hashVersions)) {
      expect(new Set(Object.keys(hashes)).size).toBe(
        Object.keys(hashes).length,
      );
    }
  });

  it('turns data from before the upgrade into a backup it can import', async () => {
    installFakeBrowserStorage();
    await legacyPlainCollection('user_documents', 1, [{ id: 'a' }]);

    const blob = await exportLegacyBackup({ encrypted: false }, specs);
    const text = await new Promise<string>((resolve) => {
      const reader = new FileReader();
      reader.onload = () => resolve(reader.result as string);
      reader.readAsText(blob);
    });
    const prepared = await prepareBackup(JSON.parse(text), specs);

    expect(prepared).toEqual({ user_documents: [{ id: 'a', two: true }] });
  });
});
