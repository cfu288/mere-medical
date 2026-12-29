import { installFakeBrowserStorage } from '../../test-utils/fakeBrowserStorage';
import {
  rxDb13EncryptedFile,
  rxDb13PlainCollection,
} from '../../test-utils/rxDb13StorageFixtures';
import { rxDb13LokiSignature } from './names';
import { RxDb13PasswordError, streamRxDb13Records } from './reader';
import type { CollectionSpec } from '../collections';
import type { DatabaseCredentials } from '../storageState';

type Doc = Record<string, unknown>;

const specs: Record<string, CollectionSpec> = {
  notes: {
    schema: { version: 2, primaryKey: 'id' } as CollectionSpec['schema'],
    migrationStrategies: {
      1: (doc: Doc) => ({ ...doc, words: 1 }),
      2: (doc: Doc) => (doc['gone'] ? null : { ...doc, id: `v2-${doc['id']}` }),
    },
  },
};

async function read(credentials: DatabaseCredentials = { mode: 'plain' }) {
  const stream = await streamRxDb13Records(credentials, specs, 2);
  const docs: Doc[] = [];
  for await (const batch of stream.batches) {
    docs.push(...batch.docs);
  }
  return docs;
}

describe('reading data from before the upgrade', () => {
  beforeEach(installFakeBrowserStorage);

  it('if a collection is at the current version, then non-deleted documents are returned without RxDB fields', async () => {
    await rxDb13PlainCollection('notes', 2, [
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

  it('if a collection is at an older version, then every migration strategy runs and null results are omitted', async () => {
    await rxDb13PlainCollection('notes', 0, [
      { id: 'a', text: 'one' },
      { id: 'b', text: 'two', gone: true },
    ]);

    expect(await read()).toEqual([{ id: 'v2-a', text: 'one', words: 1 }]);
  });

  it('if an interrupted migration left two version stores, then the higher stored version is kept per key', async () => {
    await rxDb13PlainCollection('notes', 2, [{ id: 'v2-a', text: 'migrated' }]);
    await rxDb13PlainCollection('notes', 1, [
      { id: 'a', text: 'left behind' },
      { id: 'c', text: 'not yet moved' },
    ]);

    expect(await read()).toEqual([
      { id: 'v2-a', text: 'migrated' },
      { id: 'v2-c', text: 'not yet moved' },
    ]);
  });

  it('if a store is not listed by RxDB 13, then its documents are ignored', async () => {
    await rxDb13PlainCollection('notes', 2, [{ id: 'a', text: 'current' }]);
    await rxDb13PlainCollection(
      'notes',
      1,
      [{ id: 'old', text: 'removed long ago' }],
      false,
    );

    expect(await read()).toEqual([{ id: 'a', text: 'current' }]);
  });

  it('if RxDB 13 escaped field names for Dexie, then the original field names are restored', async () => {
    await rxDb13PlainCollection('notes', 2, [{ id: 'a', __a: { __b: 1 } }]);

    expect(await read()).toEqual([{ id: 'a', '|a': { '|b': 1 } }]);
  });

  describe('encrypted', () => {
    const source = { mode: 'encrypted' as const, password: 'correct horse' };

    beforeEach(() =>
      rxDb13EncryptedFile('correct horse', {
        'notes-1': [
          { id: 'b', text: 'two' },
          { id: 'a', text: 'one', _rev: '1-x' },
        ],
      }),
    );

    it('if the encrypted database password is correct, then documents are decrypted, migrated, and sorted by key', async () => {
      expect(await read(source)).toEqual([
        { id: 'v2-a', text: 'one' },
        { id: 'v2-b', text: 'two' },
      ]);
    });

    it.each(['wrong', ''])(
      'if password %p is wrong for the encrypted file, then RxDb13PasswordError is thrown',
      async (password) => {
        await expect(
          streamRxDb13Records({ mode: 'encrypted', password }, specs),
        ).rejects.toBeInstanceOf(RxDb13PasswordError);
      },
    );

    it('if an encrypted file is decrypted, then the returned stream includes the file signature', async () => {
      const stream = await streamRxDb13Records(source, specs);

      expect(stream.signature).toBe(await rxDb13LokiSignature());
    });
  });
});
