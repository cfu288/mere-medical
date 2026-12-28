// Stores each record as its own encrypted IndexedDB row so a single save
// doesn't rewrite the whole database.

import { awaitTransaction, deleteIdb, awaitRequest } from './idb';

const ROW_FORMAT = 1;
const KDF_ITERATIONS = 600_000;

const SALT_BYTES = 16;
const DATA_KEY_BYTES = 32;
const IV_BYTES = 12;
const ENCRYPTION_KEY_INFO = 'mere-rows/enc';
const HMAC_KEY_INFO = 'mere-rows/mac';
// Changing this makes every saved row unreadable.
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
 * RxDB's internal rows hold schemas and database metadata, so losing them
 * makes the database unsafe to open (unlike losing a user record).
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

// `namespace` is `<collectionName>@<schemaVersion>`, e.g. `notes@0`.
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

export class RowStore {
  closed = false;
  // Write counter for the last change this tab has seen; used to sync tabs.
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
   * Opens or creates the store and loads readable records into memory because
   * RxDB cannot query encrypted rows on disk; damaged user records are
   * skipped and counted in `damagedRecordCount`, while damaged internal rows
   * throw `DamagedDatabaseError`.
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
   * Creates a new store sharing `source`'s key; use only for a replacement
   * database (such as a backup import) to avoid re-prompting for the password.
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
   * Buffers a decrypted record in memory until RxDB opens its collection.
   */
  addWaitingRecord(namespace: string, id: string, doc: unknown) {
    let docs = this.waitingRecords.get(namespace);
    if (!docs) {
      this.waitingRecords.set(namespace, (docs = new Map()));
    }
    docs.set(id, doc);
  }

  takeWaitingRecords(namespace: string): unknown[] {
    const docs = [...(this.waitingRecords.get(namespace)?.values() ?? [])];
    this.waitingRecords.delete(namespace);
    return docs;
  }

  async seqOnDisk(): Promise<number> {
    return (
      ((await awaitRequest(
        this.idb.transaction(META_STORE).objectStore(META_STORE).get(SEQ_KEY),
      )) as number | undefined) ?? 0
    );
  }

  /**
   * Advances `seq` as it reads; save `seq` beforehand and restore it if the
   * caller fails to apply the returned rows.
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
   * Callers must hold a per-store cross-tab lock (`navigator.locks`) and call
   * `readUnreadRows()` first; otherwise `this.seq` skips other tabs' writes.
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
   * Set `recordErasure` so `erasedSince()` reports the deletion to other tabs;
   * pass `false` when dropping a whole collection.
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
   * Returns every id in `ids` missing from disk if `namespace` had an erasure
   * after `seq` (including ids missing for other reasons).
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
