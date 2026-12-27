import { installFakeBrowserStorage } from '../../test-utils/fakeBrowserStorage';
import {
  legacyEncryptedFile,
  legacyPlainCollection,
} from '../../test-utils/legacyStorageFixtures';
import { legacyLokiSignature } from './names';
import {
  LegacyPasswordError,
  streamLegacy,
  type CollectionSpec,
} from './reader';
import type { DatabaseCredentials } from '../storageState';

type Doc = Record<string, unknown>;

const specs: Record<string, CollectionSpec> = {
  notes: {
    schema: { version: 2, primaryKey: 'id' },
    migrationStrategies: {
      1: (doc: Doc) => ({ ...doc, words: 1 }),
      2: (doc: Doc) => (doc['gone'] ? null : { ...doc, id: `v2-${doc['id']}` }),
    },
  },
};

async function read(credentials: DatabaseCredentials = { mode: 'plain' }) {
  const stream = await streamLegacy(credentials, specs, 2);
  const docs: Doc[] = [];
  for await (const batch of stream.batches) docs.push(...batch.docs);
  return docs;
}

describe('reading data from before the upgrade', () => {
  beforeEach(installFakeBrowserStorage);

  it('if a collection is at the current version, non-deleted documents are returned without RxDB fields', async () => {
    await legacyPlainCollection('notes', 2, [
      {
        id: 'a',
        text: 'one',
        _rev: '1-x',
        _meta: { lwt: 1 },
        _deleted: false,
        _attachments: {},
      },
      { id: 'b', text: 'two', _deleted: true },
    ]);

    expect(await read()).toEqual([{ id: 'a', text: 'one' }]);
  });

  it('if a collection is at an older version, every migration strategy runs and null results are omitted', async () => {
    await legacyPlainCollection('notes', 0, [
      { id: 'a', text: 'one' },
      { id: 'b', text: 'two', gone: true },
    ]);

    expect(await read()).toEqual([{ id: 'v2-a', text: 'one', words: 1 }]);
  });

  it('if an interrupted migration left two version stores, the higher stored version is kept per key', async () => {
    await legacyPlainCollection('notes', 2, [{ id: 'v2-a', text: 'migrated' }]);
    await legacyPlainCollection('notes', 1, [
      { id: 'a', text: 'left behind' },
      { id: 'c', text: 'not yet moved' },
    ]);

    expect(await read()).toEqual([
      { id: 'v2-a', text: 'migrated' },
      { id: 'v2-c', text: 'not yet moved' },
    ]);
  });

  it('if a store is not listed by RxDB 13, its documents are ignored', async () => {
    await legacyPlainCollection('notes', 2, [{ id: 'a', text: 'current' }]);
    await legacyPlainCollection(
      'notes',
      1,
      [{ id: 'old', text: 'removed long ago' }],
      false,
    );

    expect(await read()).toEqual([{ id: 'a', text: 'current' }]);
  });

  it('if RxDB 13 escaped field names for Dexie, the original field names are restored', async () => {
    await legacyPlainCollection('notes', 2, [{ id: 'a', __a: { __b: 1 } }]);

    expect(await read()).toEqual([{ id: 'a', '|a': { '|b': 1 } }]);
  });

  describe('encrypted', () => {
    const source = { mode: 'encrypted' as const, password: 'correct horse' };

    beforeEach(() =>
      legacyEncryptedFile('correct horse', {
        'notes-1': [
          { id: 'b', text: 'two' },
          { id: 'a', text: 'one', _rev: '1-x' },
        ],
      }),
    );

    it('if the encrypted database password is correct, documents are decrypted, migrated, and sorted by key', async () => {
      expect(await read(source)).toEqual([
        { id: 'v2-a', text: 'one' },
        { id: 'v2-b', text: 'two' },
      ]);
    });

    it.each(['wrong', ''])(
      'if password %p is wrong for the encrypted file, LegacyPasswordError is thrown',
      async (password) => {
        await expect(
          streamLegacy({ mode: 'encrypted', password }, specs),
        ).rejects.toBeInstanceOf(LegacyPasswordError);
      },
    );

    it('if an encrypted file is decrypted, the returned stream includes the file signature', async () => {
      const stream = await streamLegacy(source, specs);

      expect(stream.signature).toBe(await legacyLokiSignature());
    });

    it('when an encrypted file is read, the file signature remains unchanged', async () => {
      const before = await legacyLokiSignature();
      await read(source);

      expect(await legacyLokiSignature()).toBe(before);
    });
  });
});
