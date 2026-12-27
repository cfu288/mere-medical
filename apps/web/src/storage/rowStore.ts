// Storing all records in one encrypted file would force every save to rewrite
// every record. This module stores each record as its own encrypted row in
// IndexedDB. The password only unlocks a random data key, and the key that
// encrypts the rows is derived from that data key.

import { awaitTransaction, deleteIdb, awaitRequest } from './idb';

const ROW_FORMAT = 1;
const KDF_ITERATIONS = 600_000;

const SALT_BYTES = 16;
const DATA_KEY_BYTES = 32;
const IV_BYTES = 12;
const ENCRYPTION_KEY_INFO = 'mere-rows/enc';
const HMAC_KEY_INFO = 'mere-rows/mac';
/**
 * Separates the namespace from the record ID, so two different pairs never
 * give the same row key. Changing this value makes every saved row unreadable.
 */
const NAMESPACE_SEPARATOR = '\u0000';

const META_STORE = 'meta';
const ROWS_STORE = 'rows';
const INTERNAL_STORE = 'internal';
const HEADER_KEY = 'header';
const SEQ_KEY = 'seq';
const ERASED_KEY_PREFIX = 'erased:';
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
/**
 * Thrown when the password is correct but data that RxDB needs did not decrypt,
 * so the user is not told that the password is wrong. A damaged user record
 * does not throw, because the other records can still be used; it adds to
 * `damagedRecordCount`.
 */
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

/**
 * One record. `namespace` holds the collection name and schema version,
 * because the same record ID can appear in more than one collection.
 */
export type RowDoc = { namespace: string; id: string; doc: unknown };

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
 * Provides an encrypted database on disk with one encrypted row per record.
 * Someone reading the disk cannot see record contents or record IDs.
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
   * Decrypts all records into memory, because RxDB cannot search encrypted
   * ones. Creates a new store with the given password if none exists. Throws
   * `WrongPasswordError` on a bad password, or `DamagedDatabaseError` if data
   * that RxDB needs does not decrypt.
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
   * Creates an empty store that opens with the same password as `source`, so
   * importing a backup does not ask for the password again. Throws if a store
   * with this name exists.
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
    // Read seq before scanning rows so the first readUnreadRows() catches
    // concurrent writes from other tabs.
    this.seq = await this.seqOnDisk();
    const internal = (await awaitRequest(
      this.idb.transaction(INTERNAL_STORE).objectStore(INTERNAL_STORE).getAll(),
    )) as Row[];
    const damagedInternal = await this.decryptRows(internal);
    if (damagedInternal) {
      throw new DamagedDatabaseError(damagedInternal);
    }
    // Read rows in pages so the encrypted rows are not all in memory at once.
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
      this.damagedRecordCount += await this.decryptRows(page);
    }
  }

  private async decryptRows(
    rows: Row[],
    documents?: RowDoc[],
  ): Promise<number> {
    let damaged = 0;
    for (let i = 0; i < rows.length; i += DECRYPT_BATCH_SIZE) {
      await Promise.all(
        rows.slice(i, i + DECRYPT_BATCH_SIZE).map(async (row) => {
          try {
            const plain = await unseal(
              this.encryptionKey,
              row.sealed,
              textEncoder.encode(row.key),
            );
            const content: RowDoc = JSON.parse(textDecoder.decode(plain));
            const { namespace, id, doc } = content;
            if ((await this.rowKey(namespace, id)) !== row.key) {
              throw new Error('row key mismatch');
            }
            if (documents) {
              documents.push(content);
            } else {
              this.addWaitingRecord(namespace, id, doc);
            }
          } catch {
            damaged++;
          }
        }),
      );
    }
    return damaged;
  }

  private async rowKey(namespace: string, id: string) {
    const digest = await crypto.subtle.sign(
      'HMAC',
      this.hmacKey,
      textEncoder.encode(`${namespace}${NAMESPACE_SEPARATOR}${id}`),
    );
    return toHex(new Uint8Array(digest));
  }

  private async erasedKey(namespace: string) {
    return `${ERASED_KEY_PREFIX}${await this.rowKey(namespace, '')}`;
  }

  /**
   * Keeps a decrypted record in memory until RxDB opens its collection, because
   * records are often read from disk before that and would otherwise be missing
   * from the app. It does not save the record to disk.
   */
  addWaitingRecord(namespace: string, id: string, doc: unknown) {
    let docs = this.waitingRecords.get(namespace);
    if (!docs) {
      this.waitingRecords.set(namespace, (docs = new Map()));
    }
    docs.set(id, doc);
  }

  /**
   * Hands RxDB the decrypted records of a collection it is opening. It also
   * removes them from this store, so they are not held in memory twice.
   */
  takeWaitingRecords(namespace: string): unknown[] {
    const docs = [...(this.waitingRecords.get(namespace)?.values() ?? [])];
    this.waitingRecords.delete(namespace);
    return docs;
  }

  /**
   * Returns the number of the latest save by any tab. If it is higher than
   * `seq`, this tab has saves to read.
   */
  async seqOnDisk(): Promise<number> {
    return (
      ((await awaitRequest(
        this.idb.transaction(META_STORE).objectStore(META_STORE).get(SEQ_KEY),
      )) as number | undefined) ?? 0
    );
  }

  /**
   * Returns records that other tabs saved since the last call, and advances
   * `seq` past them. If you cannot apply them, set `seq` back, or this tab
   * never sees them.
   */
  async readUnreadRows(): Promise<RowDoc[]> {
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
    const documents: RowDoc[] = [];
    this.damagedRecordCount += await this.decryptRows(
      [...internal, ...rows],
      documents,
    );
    this.seq = Math.max(this.seq, seq ?? 0);
    return documents;
  }

  /**
   * Encrypts records and saves them to disk. Hold the cross-tab write lock
   * and call `readUnreadRows` first, or this tab misses saves from other tabs.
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
    // Ask the browser to flush writes to disk so committed data survives a
    // crash, not just a tab close.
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
   * Removes records from disk for good, so deleted health records do not stay
   * there. Pass `recordErasure` `true` so a tab that missed the deletion drops
   * the records too, or `false` when removing the whole collection. Hold the
   * cross-tab write lock, or a save that another tab makes meanwhile could be
   * deleted.
   */
  async erase(
    namespace: string,
    ids: string[],
    { recordErasure }: { recordErasure: boolean },
  ) {
    if (this.closed) {
      throw new Error('row store closed');
    }
    const keys = await Promise.all(ids.map((id) => this.rowKey(namespace, id)));
    const erasedKey = await this.erasedKey(namespace);
    const store = storeOf(namespace);
    const tx = this.idb.transaction([META_STORE, store], 'readwrite', {
      durability: 'strict',
    });
    for (const key of keys) {
      tx.objectStore(store).delete(key);
    }
    const meta = tx.objectStore(META_STORE);
    if (recordErasure) {
      meta.put(this.seq, erasedKey);
    } else {
      meta.delete(erasedKey);
    }
    await awaitTransaction(tx);
  }

  /**
   * Finds which of the given `ids` another tab erased after save number `seq`.
   * An erased row leaves nothing to read, so without this check the tab would
   * keep showing the record.
   */
  async erasedSince(
    seq: number,
    namespace: string,
    ids: string[],
  ): Promise<string[]> {
    const erasedKey = await this.erasedKey(namespace);
    const store = storeOf(namespace);
    const tx = this.idb.transaction([META_STORE, store]);
    const erasedUpTo = (await awaitRequest(
      tx.objectStore(META_STORE).get(erasedKey),
    )) as number | undefined;
    if (erasedUpTo === undefined || erasedUpTo <= seq) {
      return [];
    }
    const savedKeys = new Set(
      await awaitRequest(tx.objectStore(store).getAllKeys()),
    );
    const keys = await Promise.all(ids.map((id) => this.rowKey(namespace, id)));
    return ids.filter((_, i) => !savedKeys.has(keys[i]));
  }

  /**
   * Drops the waiting records that `erasedSince` reports as erased, so RxDB
   * never loads them.
   */
  async dropErasedWaitingRecords(seq: number) {
    for (const [namespace, docs] of this.waitingRecords) {
      const erased = await this.erasedSince(seq, namespace, [...docs.keys()]);
      for (const id of erased) {
        docs.delete(id);
      }
    }
  }

  close() {
    if (this.closed) {
      return;
    }
    this.closed = true;
    this.waitingRecords.clear();
    this.idb.close();
  }
}

export function deleteRowStore(name: string): Promise<void> {
  return deleteIdb(rowStoreIdbName(name));
}
