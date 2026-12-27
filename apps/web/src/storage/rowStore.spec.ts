import { installFakeBrowserStorage } from '../test-utils/fakeBrowserStorage';
import { request } from './idb';
import {
  DamagedDatabaseError,
  RowStore,
  rowStoreIdbName,
  WrongPasswordError,
} from './rowStore';

const NAME = 'spec';
const NAMESPACE = 'notes@0';

async function create(password = 'correct horse') {
  return (await RowStore.open(NAME, password, { create: true })) as RowStore;
}

async function editRows(
  storeName: 'rows' | 'internal',
  edit: (
    rows: { key: string; sealed: Uint8Array; seq: number }[],
    store: IDBObjectStore,
  ) => void,
) {
  const db = await request(indexedDB.open(rowStoreIdbName(NAME)));
  const tx = db.transaction(storeName, 'readwrite');
  const store = tx.objectStore(storeName);
  edit(await request(store.getAll()), store);
  await new Promise((resolve) => (tx.oncomplete = resolve));
  db.close();
}

describe('RowStore', () => {
  beforeEach(installFakeBrowserStorage);

  it('returns undefined for a store that does not exist, without creating it', async () => {
    expect(await RowStore.open(NAME, 'pw')).toBeUndefined();
    expect(await RowStore.open(NAME, 'pw')).toBeUndefined();
  });

  it('gives back what was written after a reopen with the password', async () => {
    const store = await create();
    await store.write([
      { namespace: NAMESPACE, id: 'a', doc: { id: 'a', text: 'hello' } },
    ]);
    store.close();

    const reopened = (await RowStore.open(NAME, 'correct horse')) as RowStore;

    expect(reopened.take(NAMESPACE)).toEqual([{ id: 'a', text: 'hello' }]);
    expect(reopened.stats).toEqual({ rows: 1, damagedRecords: 0 });
  });

  it.each(['wrong', ''])('rejects the password %p', async (password) => {
    (await create()).close();

    await expect(RowStore.open(NAME, password)).rejects.toBeInstanceOf(
      WrongPasswordError,
    );
  });

  it('stores nothing readable: no id, namespace or content in a row', async () => {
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

  it('leaves out and counts a damaged record, and still opens', async () => {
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

    const reopened = (await RowStore.open(NAME, 'correct horse')) as RowStore;

    expect(reopened.stats.damagedRecords).toBe(1);
    expect(reopened.take(NAMESPACE)).toHaveLength(1);
  });

  it('treats a row moved under another key as damaged', async () => {
    const store = await create();
    await store.write([
      { namespace: NAMESPACE, id: 'a', doc: { id: 'a' } },
      { namespace: NAMESPACE, id: 'b', doc: { id: 'b' } },
    ]);
    store.close();
    await editRows('rows', (rows, os) => {
      os.put({ ...rows[0], sealed: rows[1].sealed });
    });

    const reopened = (await RowStore.open(NAME, 'correct horse')) as RowStore;

    expect(reopened.stats.damagedRecords).toBe(1);
  });

  it('refuses to open when RxDB bookkeeping is damaged', async () => {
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

  it('lets a second tab read what the first wrote since it last looked', async () => {
    const first = await create();
    const second = (await RowStore.open(NAME, 'correct horse')) as RowStore;

    await first.write([
      { namespace: NAMESPACE, id: 'a', doc: { id: 'a', n: 1 } },
    ]);
    await first.write([
      { namespace: NAMESPACE, id: 'a', doc: { id: 'a', n: 2 } },
    ]);

    expect(await second.readSince()).toEqual([
      { namespace: NAMESPACE, id: 'a', doc: { id: 'a', n: 2 } },
    ]);
    expect(await second.readSince()).toEqual([]);
    expect(second.seq).toBe(first.seq);
  });

  it('counts a row from another tab that it cannot read, and reads the rest', async () => {
    const first = await create();
    const second = (await RowStore.open(NAME, 'correct horse')) as RowStore;
    await first.write([
      { namespace: NAMESPACE, id: 'a', doc: { id: 'a' } },
      { namespace: NAMESPACE, id: 'b', doc: { id: 'b' } },
    ]);
    await editRows('rows', (rows, os) => {
      rows[0].sealed[20] ^= 1;
      os.put(rows[0]);
    });

    expect(await second.readSince()).toHaveLength(1);
    expect(second.stats.damagedRecords).toBe(1);
  });

  it('deletes rows and removes everything on destroy', async () => {
    const store = await create();
    await store.write([{ namespace: NAMESPACE, id: 'a', doc: { id: 'a' } }]);
    await store.write([], [{ namespace: NAMESPACE, id: 'a' }]);
    await editRows('rows', (rows) => expect(rows).toHaveLength(0));

    await store.destroy();

    expect(await RowStore.open(NAME, 'correct horse')).toBeUndefined();
  });
});
