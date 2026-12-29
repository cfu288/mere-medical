import { installFakeBrowserStorage } from '../test-utils/fakeBrowserStorage';
import { awaitRequest } from './idb';
import {
  DamagedDatabaseError,
  RowStore,
  rowStoreIdbName,
  WrongPasswordError,
} from './rowStore';

const NAME = 'spec';
const NAMESPACE = 'notes@0';

async function create(password = 'correct horse') {
  return RowStore.open(NAME, password);
}

async function editRows(
  storeName: 'rows' | 'internal',
  edit: (
    rows: { key: string; sealed: Uint8Array; seq: number }[],
    store: IDBObjectStore,
  ) => void,
) {
  const db = await awaitRequest(indexedDB.open(rowStoreIdbName(NAME)));
  const tx = db.transaction(storeName, 'readwrite');
  const store = tx.objectStore(storeName);
  edit(await awaitRequest(store.getAll()), store);
  await new Promise((resolve) => (tx.oncomplete = resolve));
  db.close();
}

describe('RowStore', () => {
  beforeEach(installFakeBrowserStorage);

  it('when a store is reopened with the password, then written documents are returned with no damaged records', async () => {
    const store = await create();
    await store.write([
      { namespace: NAMESPACE, id: 'a', doc: { id: 'a', text: 'hello' } },
    ]);
    store.close();

    const reopened = await RowStore.open(NAME, 'correct horse');

    expect(reopened.takeWaitingRecords(NAMESPACE)).toEqual([
      { id: 'a', text: 'hello' },
    ]);
    expect(reopened.damagedRecordCount).toBe(0);
  });

  it.each(['wrong', ''])(
    'if a store is opened with password %p, then WrongPasswordError is thrown',
    async (password) => {
      (await create()).close();

      await expect(RowStore.open(NAME, password)).rejects.toBeInstanceOf(
        WrongPasswordError,
      );
    },
  );

  it('if a store with the same name already exists, then createWithSameKey throws and existing records stay readable', async () => {
    const existing = await create('correct horse');
    await existing.write([
      { namespace: NAMESPACE, id: 'a', doc: { id: 'a', text: 'hello' } },
    ]);
    existing.close();
    const source = await RowStore.open('source', 'another password');

    await expect(RowStore.createWithSameKey(source, NAME)).rejects.toThrow();

    const reopened = await RowStore.open(NAME, 'correct horse');
    expect(reopened.takeWaitingRecords(NAMESPACE)).toEqual([
      { id: 'a', text: 'hello' },
    ]);
  });

  it('when a document is written, then no id, namespace, or content is readable in stored rows', async () => {
    const store = await create();
    await store.write([
      { namespace: NAMESPACE, id: 'patient-123', doc: { name: 'Jane Roe' } },
    ]);

    await editRows('rows', (rows) => {
      const text = rows
        .map((row) => row.key + new TextDecoder().decode(row.sealed))
        .join();
      expect(text).not.toMatch(/patient-123|notes|Jane/);
    });
  });

  it('if a stored row is damaged, then the store opens without that row and counts one damaged record', async () => {
    const store = await create();
    await store.write([
      { namespace: NAMESPACE, id: 'a', doc: { id: 'a' } },
      { namespace: NAMESPACE, id: 'b', doc: { id: 'b' } },
    ]);
    store.close();
    await editRows('rows', (rows, os) => {
      rows[0].sealed[20] ^= 1;
      os.put(rows[0]);
    });

    const reopened = await RowStore.open(NAME, 'correct horse');

    expect(reopened.damagedRecordCount).toBe(1);
    expect(reopened.takeWaitingRecords(NAMESPACE)).toHaveLength(1);
  });

  it('if sealed data is moved under another key, then reopening counts one damaged record', async () => {
    const store = await create();
    await store.write([
      { namespace: NAMESPACE, id: 'a', doc: { id: 'a' } },
      { namespace: NAMESPACE, id: 'b', doc: { id: 'b' } },
    ]);
    store.close();
    await editRows('rows', (rows, os) => {
      os.put({ ...rows[0], sealed: rows[1].sealed });
    });

    const reopened = await RowStore.open(NAME, 'correct horse');

    expect(reopened.damagedRecordCount).toBe(1);
  });

  it('if RxDB internal bookkeeping is damaged, then RowStore.open throws DamagedDatabaseError', async () => {
    const store = await create();
    await store.write([
      { namespace: '_rxdb_internal@0', id: 'x', doc: { id: 'x' } },
    ]);
    store.close();
    await editRows('internal', (rows, os) => {
      rows[0].sealed[20] ^= 1;
      os.put(rows[0]);
    });

    await expect(RowStore.open(NAME, 'correct horse')).rejects.toBeInstanceOf(
      DamagedDatabaseError,
    );
  });

  it('when one tab writes updates, then reading unread rows on a second tab returns the unread changes and the latest write counter', async () => {
    const first = await create();
    const second = await RowStore.open(NAME, 'correct horse');

    await first.write([
      { namespace: NAMESPACE, id: 'a', doc: { id: 'a', n: 1 } },
    ]);
    await first.write([
      { namespace: NAMESPACE, id: 'a', doc: { id: 'a', n: 2 } },
    ]);

    const unread = await second.readUnreadRows();
    expect(unread.documents).toEqual([
      { namespace: NAMESPACE, id: 'a', doc: { id: 'a', n: 2 } },
    ]);
    expect(unread.seq).toBe(first.seq);
  });

  it('if a row from another tab is damaged, then reading unread rows returns the valid rows and counts the damaged record', async () => {
    const first = await create();
    const second = await RowStore.open(NAME, 'correct horse');
    await first.write([
      { namespace: NAMESPACE, id: 'a', doc: { id: 'a' } },
      { namespace: NAMESPACE, id: 'b', doc: { id: 'b' } },
    ]);
    await editRows('rows', (rows, os) => {
      rows[0].sealed[20] ^= 1;
      os.put(rows[0]);
    });

    expect((await second.readUnreadRows()).documents).toHaveLength(1);
    expect(second.damagedRecordCount).toBe(1);
  });

  it('when a record is erased, then its row is deleted from disk', async () => {
    const store = await create();
    await store.write([{ namespace: NAMESPACE, id: 'a', doc: { id: 'a' } }]);

    await store.erase(NAMESPACE, ['a']);

    await editRows('rows', (rows) => expect(rows).toHaveLength(0));
  });
});
