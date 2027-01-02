/**
 * Encrypted row storage backed by IndexedDB.
 *
 * Each store keeps a password-wrapped data key in a header and derives
 * separate keys to encrypt row contents and hash row keys. Every write
 * increments a sequence number so other tabs can read only newer changes.
 */

import { awaitTransaction, deleteIdb, awaitRequest } from './idb';

const ROW_FORMAT = 1;
const KDF_ITERATIONS = 600_000;

const SALT_BYTES = 16;
const DATA_KEY_BYTES = 32;
const IV_BYTES = 12;
// Changing this makes every saved row unreadable.
const ENCRYPTION_KEY_INFO = 'mere-rows/enc';
// Changing these changes row keys, so future saves duplicate existing rows.
const HMAC_KEY_INFO = 'mere-rows/mac';
const NAMESPACE_SEPARATOR = '\u0000';

const META_STORE = 'meta';
const ROWS_STORE = 'rows';
const INTERNAL_STORE = 'internal';
const HEADER_KEY = 'header';
const SEQ_KEY = 'seq';
const SEQ_INDEX = 'seq';
const RXDB_INTERNAL_PREFIX = '_rxdb_internal@';

const LOAD_PAGE_SIZE = 1000;
const DECRYPT_BATCH_SIZE = 256;

const textEncoder = new TextEncoder();
const textDecoder = new TextDecoder();

export class WrongPasswordError extends Error {
  constructor() {
    super('wrong password');
    this.name = 'WrongPasswordError';
  }
}
export class DamagedDatabaseError extends Error {
  constructor(public readonly count: number) {
    super(`${count} internal rows could not be decrypted`);
    this.name = 'DamagedDatabaseError';
  }
}

type Header = {
  format: number;
  kdf: {
    name: 'PBKDF2';
    hash: 'SHA-256';
    iterations: number;
    salt: Uint8Array;
  };
  wrappedKey: Uint8Array;
};
type Row = { key: string; sealed: Uint8Array; seq: number };

export type RowDoc = { namespace: string; id: string; doc: unknown };

/**
 * Returns the IndexedDB database name for a row store.
 *
 * @param name Logical database name used when opening the store.
 * @returns The IndexedDB database name with the `-rows` suffix.
 */
export const rowStoreIdbName = (name: string) => `${name}-rows`;

const storeOf = (namespace: string) =>
  namespace.startsWith(RXDB_INTERNAL_PREFIX) ? INTERNAL_STORE : ROWS_STORE;
const toHex = (bytes: Uint8Array) =>
  Array.from(bytes, (byte) => byte.toString(16).padStart(2, '0')).join('');

async function openIdb(name: string): Promise<IDBDatabase> {
  const req = indexedDB.open(name, 1);
  req.onupgradeneeded = () => {
    const db = req.result;
    db.createObjectStore(META_STORE);
    for (const store of [ROWS_STORE, INTERNAL_STORE]) {
      db.createObjectStore(store, { keyPath: 'key' }).createIndex(
        SEQ_INDEX,
        'seq',
      );
    }
  };
  return awaitRequest(req);
}

const readHeader = (idb: IDBDatabase): Promise<Header | undefined> =>
  awaitRequest(
    idb.transaction(META_STORE).objectStore(META_STORE).get(HEADER_KEY),
  );

async function writeHeader(idb: IDBDatabase, header: Header) {
  const tx = idb.transaction(META_STORE, 'readwrite', { durability: 'strict' });
  tx.objectStore(META_STORE).add(header, HEADER_KEY);
  await awaitTransaction(tx);
}

async function passwordKey(
  password: string,
  salt: Uint8Array,
  iterations: number,
) {
  // WebKit rejects empty PBKDF2 key material with an OperationError.
  if (!password) {
    throw new WrongPasswordError();
  }
  const base = await crypto.subtle.importKey(
    'raw',
    textEncoder.encode(password),
    'PBKDF2',
    false,
    ['deriveKey'],
  );
  return crypto.subtle.deriveKey(
    { name: 'PBKDF2', hash: 'SHA-256', salt: salt as BufferSource, iterations },
    base,
    { name: 'AES-GCM', length: 256 },
    false,
    ['encrypt', 'decrypt'],
  );
}

async function seal(
  key: CryptoKey,
  plain: Uint8Array,
  additionalData?: Uint8Array,
) {
  const iv = crypto.getRandomValues(new Uint8Array(IV_BYTES));
  const ciphertext = new Uint8Array(
    await crypto.subtle.encrypt(
      {
        name: 'AES-GCM',
        iv,
        ...(additionalData
          ? { additionalData: additionalData as BufferSource }
          : {}),
      },
      key,
      plain as BufferSource,
    ),
  );
  const sealed = new Uint8Array(IV_BYTES + ciphertext.length);
  sealed.set(iv);
  sealed.set(ciphertext, IV_BYTES);
  return sealed;
}

async function unseal(
  key: CryptoKey,
  sealed: Uint8Array,
  additionalData?: Uint8Array,
) {
  return new Uint8Array(
    await crypto.subtle.decrypt(
      {
        name: 'AES-GCM',
        iv: sealed.subarray(0, IV_BYTES) as BufferSource,
        ...(additionalData
          ? { additionalData: additionalData as BufferSource }
          : {}),
      },
      key,
      sealed.subarray(IV_BYTES) as BufferSource,
    ),
  );
}

async function subKeys(dataKey: Uint8Array) {
  const inputKey = await crypto.subtle.importKey(
    'raw',
    dataKey as BufferSource,
    'HKDF',
    false,
    ['deriveKey'],
  );
  const derive = (
    info: string,
    algorithm: AesKeyGenParams | HmacKeyGenParams,
    usages: KeyUsage[],
  ) =>
    crypto.subtle.deriveKey(
      {
        name: 'HKDF',
        hash: 'SHA-256',
        salt: new Uint8Array(32),
        info: textEncoder.encode(info),
      },
      inputKey,
      algorithm,
      false,
      usages,
    );
  return {
    encryptionKey: await derive(
      ENCRYPTION_KEY_INFO,
      { name: 'AES-GCM', length: 256 },
      ['encrypt', 'decrypt'],
    ),
    hmacKey: await derive(
      HMAC_KEY_INFO,
      { name: 'HMAC', hash: 'SHA-256', length: 256 },
      ['sign'],
    ),
  };
}

async function createDataKey(idb: IDBDatabase, password: string) {
  const dataKey = crypto.getRandomValues(new Uint8Array(DATA_KEY_BYTES));
  const salt = crypto.getRandomValues(new Uint8Array(SALT_BYTES));
  await writeHeader(idb, {
    format: ROW_FORMAT,
    kdf: {
      name: 'PBKDF2',
      hash: 'SHA-256',
      iterations: KDF_ITERATIONS,
      salt,
    },
    wrappedKey: await seal(
      await passwordKey(password, salt, KDF_ITERATIONS),
      dataKey,
    ),
  });
  return dataKey;
}

async function unwrapDataKey(header: Header, password: string) {
  if (header.format !== ROW_FORMAT) {
    throw new Error(`unsupported row format ${header.format}`);
  }
  const { salt, iterations } = header.kdf;
  const key = await passwordKey(password, salt, iterations);
  try {
    return await unseal(key, header.wrappedKey);
  } catch {
    throw new WrongPasswordError();
  }
}

/**
 * Manages an open encrypted IndexedDB database and its derived keys.
 *
 * Opening a store decrypts all saved rows into a waiting buffer keyed by
 * namespace until a caller claims them with `takeWaitingRecords`. The store
 * also tracks `seq` for cross-tab reads and `damagedRecordCount` for rows
 * that failed to decrypt. Call `close` when done to release the IndexedDB
 * connection and clear buffered records.
 */
export class RowStore {
  closed = false;
  seq = 0;
  damagedRecordCount = 0;
  private waitingRecords = new Map<string, Map<string, unknown>>();

  private constructor(
    readonly name: string,
    private idb: IDBDatabase,
    private encryptionKey: CryptoKey,
    private hmacKey: CryptoKey,
  ) {}

  /**
   * Opens an existing store or creates a new one and loads its saved rows.
   *
   * Damaged user rows are skipped and counted in `damagedRecordCount`.
   *
   * @param name Logical database name used to derive the IndexedDB name.
   * @param password Non-empty password used to wrap or unwrap the data key.
   * @returns An open store with decrypted rows buffered for loading.
   * @throws `WrongPasswordError` if the password is empty or does not match.
   * @throws `DamagedDatabaseError` if any internal row fails to decrypt.
   */
  static async open(name: string, password: string): Promise<RowStore> {
    const idb = await openIdb(rowStoreIdbName(name));
    try {
      const header = await readHeader(idb);
      const dataKey = header
        ? await unwrapDataKey(header, password)
        : await createDataKey(idb, password);
      const { encryptionKey, hmacKey } = await subKeys(dataKey);
      dataKey.fill(0);
      return await RowStore.start(name, idb, encryptionKey, hmacKey);
    } catch (e) {
      idb.close();
      throw e;
    }
  }

  /**
   * Creates a new store that shares the header and keys of an open store.
   *
   * This avoids prompting for the password again when creating a replacement
   * database. Rejects if a store under `name` already has a header so existing
   * data is not overwritten.
   *
   * @param source Open store whose header and derived keys are reused.
   * @param name Logical database name for the new store.
   * @returns The new open store sharing the same encryption and HMAC keys.
   */
  static async createWithSameKey(
    source: RowStore,
    name: string,
  ): Promise<RowStore> {
    const idb = await openIdb(rowStoreIdbName(name));
    try {
      await writeHeader(idb, (await readHeader(source.idb)) as Header);
      return await RowStore.start(
        name,
        idb,
        source.encryptionKey,
        source.hmacKey,
      );
    } catch (e) {
      idb.close();
      throw e;
    }
  }

  private static async start(
    name: string,
    idb: IDBDatabase,
    encryptionKey: CryptoKey,
    hmacKey: CryptoKey,
  ) {
    const store = new RowStore(name, idb, encryptionKey, hmacKey);
    // Close so this tab does not block another tab's deleteDatabase.
    idb.onversionchange = () => store.close();
    await store.load();
    return store;
  }

  private async load() {
    // Read seq before scanning rows so readUnreadRows() catches concurrent writes.
    this.seq = await this.seqOnDisk();
    const internal = (await awaitRequest(
      this.idb.transaction(INTERNAL_STORE).objectStore(INTERNAL_STORE).getAll(),
    )) as Row[];
    const { documents, damagedCount } = await this.decryptRows(internal);
    if (damagedCount) {
      throw new DamagedDatabaseError(damagedCount);
    }
    this.addWaitingRecords(documents);
    let lastKey: string | undefined;
    for (;;) {
      const range =
        lastKey === undefined
          ? undefined
          : IDBKeyRange.lowerBound(lastKey, true);
      const page = (await awaitRequest(
        this.idb
          .transaction(ROWS_STORE)
          .objectStore(ROWS_STORE)
          .getAll(range, LOAD_PAGE_SIZE),
      )) as Row[];
      if (!page.length) {
        break;
      }
      lastKey = page[page.length - 1].key;
      const { documents, damagedCount } = await this.decryptRows(page);
      this.damagedRecordCount += damagedCount;
      this.addWaitingRecords(documents);
    }
  }

  private async decryptRows(rows: Row[]) {
    const documents: RowDoc[] = [];
    let damagedCount = 0;
    for (let i = 0; i < rows.length; i += DECRYPT_BATCH_SIZE) {
      await Promise.all(
        rows.slice(i, i + DECRYPT_BATCH_SIZE).map(async (row) => {
          try {
            const plain = await unseal(
              this.encryptionKey,
              row.sealed,
              textEncoder.encode(row.key),
            );
            documents.push(JSON.parse(textDecoder.decode(plain)));
          } catch {
            damagedCount++;
          }
        }),
      );
    }
    return { documents, damagedCount };
  }

  private async rowKey(namespace: string, id: string) {
    const digest = await crypto.subtle.sign(
      'HMAC',
      this.hmacKey,
      textEncoder.encode(`${namespace}${NAMESPACE_SEPARATOR}${id}`),
    );
    return toHex(new Uint8Array(digest));
  }

  private addWaitingRecords(documents: RowDoc[]) {
    for (const { namespace, id, doc } of documents) {
      this.addWaitingRecord(namespace, id, doc);
    }
  }

  /**
   * Buffers a decrypted document in memory until its namespace is opened.
   *
   * Replaces any waiting document with the same `id` in that namespace.
   *
   * @param namespace Collection and schema version key for the document.
   * @param id Primary key of the document within the namespace.
   * @param doc Decrypted document value to hold until claimed.
   */
  addWaitingRecord(namespace: string, id: string, doc: unknown) {
    let docs = this.waitingRecords.get(namespace);
    if (!docs) {
      this.waitingRecords.set(namespace, (docs = new Map()));
    }
    docs.set(id, doc);
  }

  /**
   * Removes and returns all waiting documents for a namespace.
   *
   * Clears the buffered entries for `namespace` so they are only claimed once.
   *
   * @param namespace Collection and schema version key to drain.
   * @returns Decrypted documents buffered for `namespace`, or an empty array.
   */
  takeWaitingRecords(namespace: string): unknown[] {
    const docs = [...(this.waitingRecords.get(namespace)?.values() ?? [])];
    this.waitingRecords.delete(namespace);
    return docs;
  }

  /**
   * Reads the latest write sequence number stored in IndexedDB.
   *
   * Use this to check whether another tab has written newer rows without
   * reading or decrypting row data.
   *
   * @returns The current sequence number on disk, or `0` before any write.
   */
  async seqOnDisk(): Promise<number> {
    return (
      ((await awaitRequest(
        this.idb.transaction(META_STORE).objectStore(META_STORE).get(SEQ_KEY),
      )) as number | undefined) ?? 0
    );
  }

  /**
   * Reads and decrypts rows written since `this.seq`.
   *
   * Caller must set `this.seq` to the returned `seq` only after applying the
   * rows. Damaged rows are skipped and counted in `damagedRecordCount`.
   *
   * @returns Decrypted unread rows and the latest sequence number on disk.
   * @throws `Error` if the store is already closed.
   */
  async readUnreadRows(): Promise<{ documents: RowDoc[]; seq: number }> {
    if (this.closed) {
      throw new Error('row store closed');
    }
    const range = IDBKeyRange.lowerBound(this.seq, true);
    const tx = this.idb.transaction([META_STORE, ROWS_STORE, INTERNAL_STORE]);
    const [internal, rows, seq] = await Promise.all([
      awaitRequest(
        tx.objectStore(INTERNAL_STORE).index(SEQ_INDEX).getAll(range),
      ) as Promise<Row[]>,
      awaitRequest(
        tx.objectStore(ROWS_STORE).index(SEQ_INDEX).getAll(range),
      ) as Promise<Row[]>,
      awaitRequest(tx.objectStore(META_STORE).get(SEQ_KEY)) as Promise<
        number | undefined
      >,
    ]);
    const { documents, damagedCount } = await this.decryptRows([
      ...internal,
      ...rows,
    ]);
    this.damagedRecordCount += damagedCount;
    return { documents, seq: seq ?? 0 };
  }

  /**
   * Encrypts and writes a batch of records in one durable transaction.
   *
   * Increments the sequence number on disk and updates `this.seq`. Does
   * nothing when `records` is empty. Callers must hold the cross-tab write
   * lock and sync unread rows first.
   *
   * @param records Documents to encrypt and save, keyed by namespace and id.
   * @throws `Error` if the store is already closed.
   */
  async write(records: RowDoc[]) {
    if (this.closed) {
      throw new Error('row store closed');
    }
    if (!records.length) {
      return;
    }
    const sealedRows = await Promise.all(
      records.map(async ({ namespace, id, doc }) => {
        const key = await this.rowKey(namespace, id);
        const content: RowDoc = { namespace, id, doc };
        const plain = textEncoder.encode(JSON.stringify(content));
        return {
          store: storeOf(namespace),
          key,
          sealed: await seal(
            this.encryptionKey,
            plain,
            textEncoder.encode(key),
          ),
        };
      }),
    );
    const tx = this.idb.transaction(
      [META_STORE, ROWS_STORE, INTERNAL_STORE],
      'readwrite',
      {
        durability: 'strict',
      },
    );
    const meta = tx.objectStore(META_STORE);
    let nextSeq = 0;
    meta.get(SEQ_KEY).onsuccess = (event) => {
      nextSeq =
        (((event.target as IDBRequest).result as number | undefined) ?? 0) + 1;
      for (const { store, key, sealed } of sealedRows) {
        tx.objectStore(store).put({ key, sealed, seq: nextSeq } satisfies Row);
      }
      meta.put(nextSeq, SEQ_KEY);
    };
    await awaitTransaction(tx);
    this.seq = nextSeq;
  }

  /**
   * Deletes rows for `ids` in `namespace` from disk.
   *
   * Does not update `seq` or notify other tabs.
   *
   * @param namespace Collection and schema version key owning the rows.
   * @param ids Document primary keys to delete from disk.
   * @throws `Error` if the store is already closed.
   */
  async erase(namespace: string, ids: string[]) {
    if (this.closed) {
      throw new Error('row store closed');
    }
    const keys = await Promise.all(ids.map((id) => this.rowKey(namespace, id)));
    const store = storeOf(namespace);
    const tx = this.idb.transaction(store, 'readwrite', {
      durability: 'strict',
    });
    for (const key of keys) {
      tx.objectStore(store).delete(key);
    }
    await awaitTransaction(tx);
  }

  /**
   * Closes the IndexedDB connection and clears any waiting records.
   *
   * Safe to call more than once. Later reads, writes, and erases on this
   * store will throw.
   */
  close() {
    if (this.closed) {
      return;
    }
    this.closed = true;
    this.waitingRecords.clear();
    this.idb.close();
  }
}

/**
 * Permanently deletes the IndexedDB database for a row store.
 *
 * Deleting triggers `onversionchange`, which closes open `RowStore` handles
 * for the same database in this tab and other tabs.
 *
 * @param name Logical database name mapped to IndexedDB via `rowStoreIdbName`.
 */
export function deleteRowStore(name: string): Promise<void> {
  return deleteIdb(rowStoreIdbName(name));
}
