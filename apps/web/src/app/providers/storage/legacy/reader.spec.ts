import { installFakeBrowserStorage } from '../../../../test-utils/fakeBrowserStorage';
import {
  legacyEncryptedFile,
  legacyPlainCollection,
} from '../../../../test-utils/legacyStorageFixtures';
import { legacyLokiSignature } from './names';
import {
  LegacyPasswordError,
  streamLegacy,
  type CollectionSpec,
  type LegacySource,
} from './reader';

type Doc = Record<string, unknown>;

// Version 1 adds a field, version 2 rewrites the primary key and drops documents marked "gone".
const specs: Record<string, CollectionSpec> = {
  notes: {
    schema: { version: 2, primaryKey: 'id' },
    migrationStrategies: {
      1: (doc: Doc) => ({ ...doc, words: 1 }),
      2: (doc: Doc) => (doc['gone'] ? null : { ...doc, id: `v2-${doc['id']}` }),
    },
  },
};

async function read(source: LegacySource = { encrypted: false }) {
  const stream = await streamLegacy(source, specs, 2);
  const docs: Doc[] = [];
  for await (const batch of stream.batches) docs.push(...batch.docs);
  return docs;
}

describe('reading data from before the upgrade', () => {
  beforeEach(installFakeBrowserStorage);

  it('returns current-version documents without their RxDB fields', async () => {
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

  it('migrates old versions with every strategy, before the key is taken', async () => {
    await legacyPlainCollection('notes', 0, [
      { id: 'a', text: 'one' },
      { id: 'b', text: 'two', gone: true },
    ]);

    expect(await read()).toEqual([{ id: 'v2-a', text: 'one', words: 1 }]);
  });

  it('prefers the higher stored version when a migration was interrupted', async () => {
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

  it('ignores a store RxDB 13 no longer lists', async () => {
    await legacyPlainCollection('notes', 2, [{ id: 'a', text: 'current' }]);
    await legacyPlainCollection(
      'notes',
      1,
      [{ id: 'old', text: 'removed long ago' }],
      false,
    );

    expect(await read()).toEqual([{ id: 'a', text: 'current' }]);
  });

  it('restores field names RxDB 13 escaped for Dexie', async () => {
    await legacyPlainCollection('notes', 2, [{ id: 'a', __a: { __b: 1 } }]);

    expect(await read()).toEqual([{ id: 'a', '|a': { '|b': 1 } }]);
  });

  describe('encrypted', () => {
    const source = { encrypted: true as const, password: 'correct horse' };

    beforeEach(() =>
      legacyEncryptedFile('correct horse', {
        'notes-1': [
          { id: 'b', text: 'two' },
          { id: 'a', text: 'one', _rev: '1-x' },
        ],
      }),
    );

    it('decrypts, migrates and returns the documents in key order', async () => {
      expect(await read(source)).toEqual([
        { id: 'v2-a', text: 'one' },
        { id: 'v2-b', text: 'two' },
      ]);
    });

    it.each(['wrong', ''])(
      'rejects the password %p before returning anything',
      async (password) => {
        await expect(
          streamLegacy({ encrypted: true, password }, specs),
        ).rejects.toBeInstanceOf(LegacyPasswordError);
      },
    );

    it('names the file it decrypted, so a later save can be told apart', async () => {
      const stream = await streamLegacy(source, specs);

      expect(stream.signature).toBe(await legacyLokiSignature());
    });

    it('does not change the file', async () => {
      const before = await legacyLokiSignature();
      await read(source);

      expect(await legacyLokiSignature()).toBe(before);
    });
  });
});
