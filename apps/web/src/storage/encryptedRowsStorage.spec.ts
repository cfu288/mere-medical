/* eslint-disable @typescript-eslint/no-explicit-any */
import { waitFor } from '@testing-library/react';
import { addRxPlugin, createRxDatabase, type RxDatabase } from 'rxdb';
import { RxDBMigrationSchemaPlugin } from 'rxdb/plugins/migration-schema';
import { RxStorageInstanceMemory } from 'rxdb/plugins/storage-memory';
import { installFakeBrowserStorage } from '../test-utils/fakeBrowserStorage';
import {
  getRxStorageEncryptedRows,
  type EncryptedRowsStorage,
} from './encryptedRowsStorage';
import { awaitRequest } from './idb';
import { RowStore, rowStoreIdbName } from './rowStore';

addRxPlugin(RxDBMigrationSchemaPlugin);

const schema = {
  version: 0,
  primaryKey: 'id',
  type: 'object',
  properties: {
    id: { type: 'string', maxLength: 100 },
    text: { type: 'string' },
  },
  required: ['id'],
} as const;

type Tab = {
  db: RxDatabase<any>;
  store: RowStore;
  storage: EncryptedRowsStorage;
};
let tabs: Tab[] = [];

const notes = { schema };
const notesWithAuthor = {
  schema: {
    ...schema,
    version: 1,
    properties: { ...schema.properties, author: { type: 'string' } },
  },
  migrationStrategies: { 1: (doc: any) => ({ ...doc, author: 'unknown' }) },
};

async function openTab(
  collection: any = notes,
  openedStore?: RowStore,
): Promise<Tab> {
  const store =
    openedStore ??
    ((await RowStore.open('spec', 'pw', { create: true })) as RowStore);
  const storage = getRxStorageEncryptedRows(store);
  const db = await createRxDatabase<any>({
    name: `tab${Math.random().toString(36).slice(2)}`,
    storage,
    multiInstance: false,
  });
  await db.addCollections({ notes: collection });
  const tab = { db, store, storage };
  tabs.push(tab);
  return tab;
}

async function closeTab(tab: Tab) {
  await tab.db.close();
  tab.storage.stop();
  tab.store.close();
  tabs = tabs.filter((openTab) => openTab !== tab);
}

async function savedRows(): Promise<IDBValidKey[]> {
  const idb = await awaitRequest(indexedDB.open(rowStoreIdbName('spec')));
  const keys = await awaitRequest(
    idb.transaction('rows').objectStore('rows').getAllKeys(),
  );
  idb.close();
  return keys;
}

const texts = async (tab: Tab) =>
  (await tab.db.notes.find({ sort: [{ id: 'asc' }] }).exec()).map(
    (doc: any) => doc.text,
  );

describe('encrypted rows storage', () => {
  beforeEach(() => {
    installFakeBrowserStorage();
    tabs = [];
  });

  afterEach(async () => {
    for (const tab of [...tabs]) await closeTab(tab);
  });

  it('if a tab closes and reopens, then saved documents are kept', async () => {
    const tab = await openTab();
    await tab.db.notes.bulkInsert([
      { id: 'a', text: 'one' },
      { id: 'b', text: 'two' },
    ]);
    await closeTab(tab);

    expect(await texts(await openTab())).toEqual(['one', 'two']);
  });

  it('if one tab inserts a document, then another tab receives the document and updated count', async () => {
    const [first, second] = [await openTab(), await openTab()];
    const counts: number[] = [];
    second.db.notes.count().$.subscribe((n: number) => counts.push(n));

    await first.db.notes.insert({ id: 'a', text: 'from the first tab' });

    await waitFor(async () =>
      expect(await texts(second)).toEqual(['from the first tab']),
    );
    await waitFor(() => expect(counts[counts.length - 1]).toBe(1));
  });

  it('if one tab updates and deletes documents, then another tab updates its count and documents', async () => {
    const [first, second] = [await openTab(), await openTab()];
    await first.db.notes.bulkInsert([
      { id: 'a', text: '1' },
      { id: 'b', text: '2' },
    ]);
    const counts: number[] = [];
    second.db.notes.count().$.subscribe((n: number) => counts.push(n));
    await waitFor(() => expect(counts[counts.length - 1]).toBe(2));

    const note = await first.db.notes.findOne('a').exec();
    await note.incrementalPatch({ text: 'changed' });
    await (await first.db.notes.findOne('b').exec()).remove();

    await waitFor(() => expect(counts[counts.length - 1]).toBe(1));
    expect(await texts(second)).toEqual(['changed']);
  });

  it('if two tabs update the same document, then the second write builds on what the first tab wrote', async () => {
    const [first, second] = [await openTab(), await openTab()];
    await first.db.notes.insert({ id: 'a', text: 'start' });
    await waitFor(async () => expect(await texts(second)).toEqual(['start']));
    const inSecond = await second.db.notes.findOne('a').exec();

    await (
      await first.db.notes.findOne('a').exec()
    ).incrementalPatch({ text: 'first wins the race' });
    await inSecond.incrementalModify((doc: any) => ({
      ...doc,
      text: `${doc.text}, then second`,
    }));

    await waitFor(async () =>
      expect(await texts(first)).toEqual(['first wins the race, then second']),
    );
  });

  it('if a tab writes documents before and while another tab opens, then the new tab receives all documents', async () => {
    const first = await openTab();
    await first.db.notes.insert({ id: 'a', text: 'before' });
    const opening = openTab();
    await first.db.notes.insert({ id: 'b', text: 'during' });

    const second = await opening;

    await waitFor(async () =>
      expect(await texts(second)).toEqual(['before', 'during']),
    );
  });

  it('if syncing rows from another tab fails once, then a later sync applies the missed documents', async () => {
    const [one, two] = [await openTab(), await openTab()];
    const read = two.store.readUnreadRows.bind(two.store);
    jest.spyOn(two.store, 'readUnreadRows').mockImplementationOnce(async () => {
      await read();
      throw new Error('out of memory');
    });
    await one.db.notes.insert({ id: 'a', text: 'one' });

    await two.storage.sync().catch(() => undefined);
    await two.storage.sync();

    expect(await texts(two)).toEqual(['one']);
  });

  it('if a deleted document is cleaned up on disk, then a lagging tab still removes that document on sync', async () => {
    const [first, second] = [await openTab(), await openTab()];
    await first.db.notes.bulkInsert([
      { id: 'a', text: 'one' },
      { id: 'b', text: 'two' },
    ]);
    await waitFor(async () =>
      expect(await texts(second)).toEqual(['one', 'two']),
    );
    second.storage.stop();
    const counts: number[] = [];
    second.db.notes.count().$.subscribe((n: number) => counts.push(n));
    const before = (await savedRows()).length;

    await (await first.db.notes.findOne('a').exec()).remove();
    await first.db.notes.storageInstance.cleanup(0);
    expect(await savedRows()).toHaveLength(before - 1);
    expect(await texts(second)).toEqual(['one', 'two']);
    await second.storage.sync();

    expect(await texts(second)).toEqual(['two']);
    await waitFor(() => expect(counts[counts.length - 1]).toBe(1));
  });

  it('if cleanup runs before the retention period ends, then the deleted row is kept on disk', async () => {
    const tab = await openTab();
    await tab.db.notes.insert({ id: 'a', text: 'one' });
    await (await tab.db.notes.findOne('a').exec()).remove();
    const before = (await savedRows()).length;

    await tab.db.notes.storageInstance.cleanup(60_000);

    expect(await savedRows()).toHaveLength(before);
  });

  it('if a deleted document is cleaned up and reinserted, then synced and reopened tabs show the new version', async () => {
    const [first, second] = [await openTab(), await openTab()];
    await first.db.notes.insert({ id: 'a', text: 'old' });
    await waitFor(async () => expect(await texts(second)).toEqual(['old']));
    second.storage.stop();

    await (await first.db.notes.findOne('a').exec()).remove();
    await first.db.notes.storageInstance.cleanup(0);
    await first.db.notes.insert({ id: 'a', text: 'new' });
    await second.storage.sync();

    expect(await texts(second)).toEqual(['new']);
    await closeTab(first);
    expect(await texts(await openTab())).toEqual(['new']);
  });

  it('if a document is deleted and cleaned up while a tab opens, then the opened tab omits that document', async () => {
    const first = await openTab();
    await first.db.notes.insert({ id: 'a', text: 'one' });
    const store = (await RowStore.open('spec', 'pw')) as RowStore;

    await (await first.db.notes.findOne('a').exec()).remove();
    await first.db.notes.storageInstance.cleanup(0);

    expect(await texts(await openTab(notes, store))).toEqual([]);
  });

  it('if memory cleanup fails, then further writes are rejected and remaining documents are kept', async () => {
    const tab = await openTab();
    await tab.db.notes.bulkInsert([
      { id: 'a', text: 'one' },
      { id: 'b', text: 'two' },
    ]);
    await (await tab.db.notes.findOne('a').exec()).remove();
    jest
      .spyOn(RxStorageInstanceMemory.prototype, 'cleanup')
      .mockRejectedValueOnce(new Error('memory failed'));

    await expect(tab.db.notes.storageInstance.cleanup(0)).rejects.toThrow(
      'memory failed',
    );
    await expect(
      tab.db.notes.insert({ id: 'c', text: 'three' }),
    ).rejects.toThrow('memory failed');

    await closeTab(tab);
    expect(await texts(await openTab())).toEqual(['two']);
  });

  it('if one tab removes a collection after cleanup, then a lagging tab keeps its existing documents', async () => {
    const [first, second] = [await openTab(), await openTab()];
    await first.db.notes.bulkInsert([
      { id: 'a', text: 'one' },
      { id: 'b', text: 'two' },
    ]);
    await waitFor(async () =>
      expect(await texts(second)).toEqual(['one', 'two']),
    );
    second.storage.stop();

    await (await first.db.notes.findOne('a').exec()).remove();
    await first.db.notes.storageInstance.cleanup(0);
    await first.db.notes.storageInstance.remove();
    await second.storage.sync();

    expect(await texts(second)).toEqual(['one', 'two']);
  });

  it('if a collection is removed, then its saved documents are deleted from disk', async () => {
    const tab = await openTab();
    await tab.db.notes.insert({ id: 'a', text: 'one' });
    await tab.db.notes.remove();
    await closeTab(tab);

    expect(await texts(await openTab())).toEqual([]);
  });

  it('if a collection schema migrates, then saved documents are converted with no damaged records', async () => {
    const before = await openTab();
    await before.db.notes.bulkInsert([
      { id: 'a', text: 'one' },
      { id: 'b', text: 'two' },
      { id: 'c', text: 'deleted' },
    ]);
    await before.db.notes.bulkRemove(['c']);
    await closeTab(before);

    await closeTab(await openTab(notesWithAuthor));
    const reopened = await openTab(notesWithAuthor);

    const docs = await reopened.db.notes.find({ sort: [{ id: 'asc' }] }).exec();
    expect(docs.map((doc: any) => [doc.id, doc.text, doc.author])).toEqual([
      ['a', 'one', 'unknown'],
      ['b', 'two', 'unknown'],
    ]);
    expect(reopened.store.stats.damagedRecordCount).toBe(0);
  });

  it('if memory write fails after disk write, then further writes are rejected and saved data is kept', async () => {
    const tab = await openTab();
    await tab.db.notes.insert({ id: 'a', text: 'one' });
    const memoryWrite = jest
      .spyOn(RxStorageInstanceMemory.prototype, 'bulkWrite')
      .mockRejectedValueOnce(new Error('memory failed'));

    await expect(tab.db.notes.insert({ id: 'b', text: 'two' })).rejects.toThrow(
      'memory failed',
    );
    memoryWrite.mockRestore();
    await expect(
      tab.db.notes.insert({ id: 'c', text: 'three' }),
    ).rejects.toThrow('memory failed');

    await closeTab(tab);
    expect(await texts(await openTab())).toEqual(['one', 'two']);
  });

  it('if a disk write fails, then the write is rejected and subsequent writes still succeed', async () => {
    const tab = await openTab();
    jest
      .spyOn(tab.store, 'write')
      .mockRejectedValueOnce(new Error('quota exceeded'));

    await expect(
      tab.db.notes.insert({ id: 'a', text: 'lost' }),
    ).rejects.toThrow('quota exceeded');
    expect(await texts(tab)).toEqual([]);
    await tab.db.notes.insert({ id: 'b', text: 'saved' });

    expect(await texts(tab)).toEqual(['saved']);
  });

  it.each(['close', 'remove'] as const)(
    'if %s has already been called on a storage instance, then close resolves without error',
    async (first) => {
      const tab = await openTab();
      const instance = tab.db.notes.storageInstance.originalStorageInstance;
      await instance[first]();
      await expect(instance.close()).resolves.toBeUndefined();
    },
  );

  it('if a document includes attachments, then bulkWrite rejects with an error', async () => {
    const tab = await openTab();
    const write = tab.db.notes.storageInstance.bulkWrite(
      [
        {
          document: {
            id: 'a',
            _deleted: false,
            _rev: '1-a',
            _meta: { lwt: 1 },
            _attachments: { f: {} },
          },
        },
      ],
      'spec',
    );

    await expect(write).rejects.toThrow(/attachments/);
  });
});
