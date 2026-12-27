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

  it('copies batches, reports progress and returns the total', async () => {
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

  it('accepts schema defaults RxDB adds to a copy', async () => {
    await expect(
      copyInto(db, [{ collection: 'notes', docs: [{ id: 'a', text: 'one' }] }]),
    ).resolves.toBe(1);
  });

  it('fails when a document is already there', async () => {
    await db.notes.insert({ id: 'a', text: 'existing' });

    await expect(
      copyInto(db, [
        { collection: 'notes', docs: [{ id: 'a', text: 'copy' }] },
      ]),
    ).rejects.toThrow(/could not be copied/);
  });

  it('replaces existing documents when asked to', async () => {
    await db.notes.insert({ id: 'a', text: 'existing' });

    await copyInto(
      db,
      [{ collection: 'notes', docs: [{ id: 'a', text: 'copy' }] }],
      undefined,
      { replaceExisting: true },
    );

    expect((await db.notes.findOne('a').exec()).text).toBe('copy');
  });

  it('fails when what was stored differs from the source', async () => {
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
