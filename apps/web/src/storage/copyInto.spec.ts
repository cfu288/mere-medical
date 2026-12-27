/* eslint-disable @typescript-eslint/no-explicit-any */
import { createRxDatabase, type RxDatabase } from 'rxdb';
import { getRxStorageMemory } from 'rxdb/plugins/storage-memory';
import { copyInto } from './copyInto';

const schema = {
  version: 0,
  primaryKey: 'id',
  type: 'object',
  properties: {
    id: { type: 'string', maxLength: 100 },
    text: { type: 'string' },
    kind: { type: 'string', default: 'note' },
  },
  required: ['id'],
} as const;

describe('copyInto', () => {
  let db: RxDatabase<any>;

  beforeEach(async () => {
    db = await createRxDatabase<any>({
      name: `copy${Math.random().toString(36).slice(2)}`,
      storage: getRxStorageMemory(),
    });
    await db.addCollections({ notes: { schema } });
  });

  afterEach(() => db.close());

  it('when copyInto copies batches, then valid docs are saved, progress is reported, and the total is returned', async () => {
    const progress: number[] = [];

    const total = await copyInto(
      db,
      [
        { collection: 'notes', docs: [{ id: 'a', text: 'one' }] },
        { collection: 'notes', docs: [{ id: 'b', text: 'two' }] },
        { collection: 'removed_collection', docs: [{ id: 'x' }] },
      ],
      (copied) => progress.push(copied),
    );

    expect(total).toBe(2);
    expect(progress).toEqual([1, 2]);
    expect(await db.notes.count().exec()).toBe(2);
  });

  it('if RxDB adds schema defaults to a copied doc, then copyInto accepts the document and returns 1', async () => {
    await expect(
      copyInto(db, [{ collection: 'notes', docs: [{ id: 'a', text: 'one' }] }]),
    ).resolves.toBe(1);
  });

  it('if a document already exists in the collection, then copyInto throws a copy error', async () => {
    await db.notes.insert({ id: 'a', text: 'existing' });

    await expect(
      copyInto(db, [
        { collection: 'notes', docs: [{ id: 'a', text: 'copy' }] },
      ]),
    ).rejects.toThrow(/could not be copied/);
  });

  it('if replaceExisting is true, then copyInto overwrites existing documents with the new copy', async () => {
    await db.notes.insert({ id: 'a', text: 'existing' });

    await copyInto(
      db,
      [{ collection: 'notes', docs: [{ id: 'a', text: 'copy' }] }],
      undefined,
      { replaceExisting: true },
    );

    expect((await db.notes.findOne('a').exec()).text).toBe('copy');
  });

  it('if the stored document differs from the source, then copyInto throws an error', async () => {
    const insert = db.notes.bulkInsert.bind(db.notes);
    jest
      .spyOn(db.notes, 'bulkInsert')
      .mockImplementation(((docs: any[]) =>
        insert(docs.map((doc) => ({ ...doc, text: 'altered' })))) as any);

    await expect(
      copyInto(db, [{ collection: 'notes', docs: [{ id: 'a', text: 'one' }] }]),
    ).rejects.toThrow(/differs after the copy/);
  });
});
