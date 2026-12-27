import { committed, deleteIdb, request } from './idb';

const ROW_FORMAT = 1;
const KDF_ITERATIONS = 600_000;

const SALT_BYTES = 16;
const DATA_KEY_BYTES = 32;
const IV_BYTES = 12;
const ENCRYPTION_KEY_INFO = 'mere-rows/enc';
const HMAC_KEY_INFO = 'mere-rows/mac';
/**
 * Separates the namespace from the record ID in the text that Mere hashes
 * into a row key, so that two different pairs never form the same text.
 * Changing it makes every saved row unreadable.
 */
const NAMESPACE_SEPARATOR = '\u0000';

const META_STORE = 'meta';
const ROWS_STORE = 'rows';
const INTERNAL_STORE = 'internal';
const HEADER_KEY = 'header';
const SEQ_KEY = 'seq';
const FLUSHED_KEY = 'flushed';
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
export type RowStoreStats = { rows: number; damagedRecordCount: number };

export const rowStoreIdbName = (name: string) => `${name}-rows`;

const storeOf = (namespace: string) =>
  namespace.startsWith(RXDB_INTERNAL_PREFIX) ? INTERNAL_STORE : ROWS_STORE;
const toHex = (bytes: Uint8Array) =>
  Array.from(bytes, (byte) => byte.toString(16).padStart(2, '0')).join('');

function openIdb(name: string, create: boolean): Promise<IDBDatabase | null> {
  return new Promise((resolve, reject) => {
    let refused = false;
    const req = indexedDB.open(name, 1);
    req.onupgradeneeded = () => {
      if (!create) {
        refused = true;
        req.transaction?.abort();
        return;
      }
      const db = req.result;
      db.createObjectStore(META_STORE);
      for (const store of [ROWS_STORE, INTERNAL_STORE]) {
        db.createObjectStore(store, { keyPath: 'key' }).createIndex(
          SEQ_INDEX,
          'seq',
        );
      }
    };
    req.onsuccess = () => resolve(req.result);
    req.onerror = (event) => {
      if (refused) {
        event.preventDefault();
        resolve(null);
      } else reject(req.error);
    };
  });
}

async function passwordKey(
  password: string,
  salt: Uint8Array,
  iterations: number,
) {
  // WebKit rejects empty PBKDF2 key material with an OperationError.
  if (!password) throw new WrongPasswordError();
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

/**
 * Stores each record as its own encrypted row in IndexedDB. The password only
 * unlocks a random data key, which yields one key to encrypt rows and another to
 * hash collection and record IDs into row keys so IDs are not readable on disk.
 */
export class RowStore {
  closed = false;
  /** Holds the error when a disk save leaves memory out of sync, so Mere blocks saves until reload. */
  failed?: Error;
  seq = 0;
  readonly stats: RowStoreStats = { rows: 0, damagedRecordCount: 0 };
  private parked = new Map<string, Map<string, unknown>>();

  private constructor(
    readonly name: string,
    private idb: IDBDatabase,
    private encryptionKey: CryptoKey,
    private hmacKey: CryptoKey,
  ) {}

  static async open(
    name: string,
    password: string,
    options: { create?: boolean } = {},
  ): Promise<RowStore | undefined> {
    const idb = await openIdb(rowStoreIdbName(name), !!options.create);
    if (!idb) return undefined;
    try {
      let header = (await request(
        idb.transaction(META_STORE).objectStore(META_STORE).get(HEADER_KEY),
      )) as Header | undefined;
      let dataKey: Uint8Array;
      if (!header) {
        if (!options.create) throw new Error(`${name} has no header`);
        dataKey = crypto.getRandomValues(new Uint8Array(DATA_KEY_BYTES));
        const salt = crypto.getRandomValues(new Uint8Array(SALT_BYTES));
        header = {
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
        };
        const tx = idb.transaction(META_STORE, 'readwrite', {
          durability: 'strict',
        });
        tx.objectStore(META_STORE).put(header, HEADER_KEY);
        await committed(tx);
      } else {
        if (header.format !== ROW_FORMAT) {
          throw new Error(`unsupported row format ${header.format}`);
        }
        const key = await passwordKey(
          password,
          header.kdf.salt,
          header.kdf.iterations,
        );
        try {
          dataKey = await unseal(key, header.wrappedKey);
        } catch {
          throw new WrongPasswordError();
        }
      }
      const { encryptionKey, hmacKey } = await subKeys(dataKey);
      dataKey.fill(0);
      const store = new RowStore(name, idb, encryptionKey, hmacKey);
      // Close so this tab does not block another tab's deleteDatabase.
      idb.onversionchange = () => store.close();
      await store.load();
      return store;
    } catch (e) {
      idb.close();
      throw e;
    }
  }

  static async createLike(source: RowStore, name: string): Promise<RowStore> {
    const idb = (await openIdb(rowStoreIdbName(name), true)) as IDBDatabase;
    try {
      const header = await request(
        source.idb
          .transaction(META_STORE)
          .objectStore(META_STORE)
          .get(HEADER_KEY),
      );
      const tx = idb.transaction(META_STORE, 'readwrite', {
        durability: 'strict',
      });
      tx.objectStore(META_STORE).put(header, HEADER_KEY);
      await committed(tx);
      const store = new RowStore(
        name,
        idb,
        source.encryptionKey,
        source.hmacKey,
      );
      idb.onversionchange = () => store.close();
      await store.load();
      return store;
    } catch (e) {
      idb.close();
      throw e;
    }
  }

  private async load() {
    // Read seq before scanning rows so the first readSince() catches writes from other tabs.
    this.seq = await this.seqOnDisk();
    const internal = (await request(
      this.idb.transaction(INTERNAL_STORE).objectStore(INTERNAL_STORE).getAll(),
    )) as Row[];
    const damagedInternal = await this.decryptInto(internal);
    if (damagedInternal) throw new DamagedDatabaseError(damagedInternal);
    this.stats.rows = internal.length;
    // Page rows to avoid holding all ciphertext and plaintext in memory at once.
    let last: string | undefined;
    for (;;) {
      const range =
        last === undefined ? undefined : IDBKeyRange.lowerBound(last, true);
      const page = (await request(
        this.idb
          .transaction(ROWS_STORE)
          .objectStore(ROWS_STORE)
          .getAll(range, LOAD_PAGE_SIZE),
      )) as Row[];
      if (!page.length) break;
      last = page[page.length - 1].key;
      this.stats.rows += page.length;
      this.stats.damagedRecordCount += await this.decryptInto(page);
    }
  }

  private async decryptInto(rows: Row[], out?: RowDoc[]): Promise<number> {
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
            if ((await this.rowKey(namespace, id)) !== row.key)
              throw new Error('row key mismatch');
            if (out) out.push(content);
            else this.park(namespace, id, doc);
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

  park(namespace: string, id: string, doc: unknown) {
    let docs = this.parked.get(namespace);
    if (!docs) this.parked.set(namespace, (docs = new Map()));
    docs.set(id, doc);
  }

  take(namespace: string): unknown[] {
    const docs = [...(this.parked.get(namespace)?.values() ?? [])];
    this.parked.delete(namespace);
    return docs;
  }

  async seqOnDisk(): Promise<number> {
    return (
      ((await request(
        this.idb.transaction(META_STORE).objectStore(META_STORE).get(SEQ_KEY),
      )) as number | undefined) ?? 0
    );
  }

  async readSince(): Promise<RowDoc[]> {
    if (this.closed) throw new Error('row store closed');
    const range = IDBKeyRange.lowerBound(this.seq, true);
    const tx = this.idb.transaction([META_STORE, ROWS_STORE, INTERNAL_STORE]);
    const [internal, rows, seq] = await Promise.all([
      request(
        tx.objectStore(INTERNAL_STORE).index(SEQ_INDEX).getAll(range),
      ) as Promise<Row[]>,
      request(
        tx.objectStore(ROWS_STORE).index(SEQ_INDEX).getAll(range),
      ) as Promise<Row[]>,
      request(tx.objectStore(META_STORE).get(SEQ_KEY)) as Promise<
        number | undefined
      >,
    ]);
    const out: RowDoc[] = [];
    this.stats.damagedRecordCount += await this.decryptInto(
      [...internal, ...rows],
      out,
    );
    this.seq = Math.max(this.seq, seq ?? 0);
    return out;
  }

  /**
   * Encrypts and saves the given records in one transaction. The caller must
   * already hold the cross-tab write lock and have applied other tabs' saves.
   */
  async write(puts: RowDoc[]) {
    if (this.closed) throw new Error('row store closed');
    if (!puts.length) return;
    const sealedRows = await Promise.all(
      puts.map(async ({ namespace, id, doc }) => {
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
    // Ask the browser to flush to disk so committed writes survive a crash, not just tab close.
    const tx = this.idb.transaction(
      [META_STORE, ROWS_STORE, INTERNAL_STORE],
      'readwrite',
      {
        durability: 'strict',
      },
    );
    const meta = tx.objectStore(META_STORE);
    let next = 0;
    meta.get(SEQ_KEY).onsuccess = (event) => {
      next =
        (((event.target as IDBRequest).result as number | undefined) ?? 0) + 1;
      for (const { store, key, sealed } of sealedRows)
        tx.objectStore(store).put({ key, sealed, seq: next } satisfies Row);
      meta.put(next, SEQ_KEY);
    };
    await committed(tx);
    this.seq = next;
  }

  /**
   * Permanently deletes the given records' rows; caller must hold the cross-tab write lock.
   * Saves the prior save number when `remember` is true (deleted-record cleanup) so lagging
   * tabs spot missed deletions, or clears it when false (version removal) to avoid false ones.
   */
  async erase(
    namespace: string,
    ids: string[],
    { remember }: { remember: boolean },
  ) {
    if (this.closed) throw new Error('row store closed');
    const keys = await Promise.all(ids.map((id) => this.rowKey(namespace, id)));
    const erasedKey = await this.erasedKey(namespace);
    const store = storeOf(namespace);
    const tx = this.idb.transaction([META_STORE, store], 'readwrite', {
      durability: 'strict',
    });
    for (const key of keys) tx.objectStore(store).delete(key);
    const meta = tx.objectStore(META_STORE);
    if (remember) meta.put(this.seq, erasedKey);
    else meta.delete(erasedKey);
    await committed(tx);
  }

  /** Returns which `ids` were erased after `seq` by comparing with disk rows, as erased rows leave nothing to read. */
  async erasedSince(
    seq: number,
    namespace: string,
    ids: string[],
  ): Promise<string[]> {
    const erasedKey = await this.erasedKey(namespace);
    const store = storeOf(namespace);
    const tx = this.idb.transaction([META_STORE, store]);
    const erasedUpTo = (await request(
      tx.objectStore(META_STORE).get(erasedKey),
    )) as number | undefined;
    if (erasedUpTo === undefined || erasedUpTo <= seq) return [];
    const savedKeys = new Set(
      await request(tx.objectStore(store).getAllKeys()),
    );
    const keys = await Promise.all(ids.map((id) => this.rowKey(namespace, id)));
    return ids.filter((_, i) => !savedKeys.has(keys[i]));
  }

  /** Removes from memory parked records that another tab erased after `seq` before their collection opens. */
  async unparkErasedSince(seq: number) {
    for (const [namespace, docs] of this.parked) {
      const erased = await this.erasedSince(seq, namespace, [...docs.keys()]);
      for (const id of erased) docs.delete(id);
    }
  }

  async flush() {
    const tx = this.idb.transaction(META_STORE, 'readwrite', {
      durability: 'strict',
    });
    tx.objectStore(META_STORE).put(Date.now(), FLUSHED_KEY);
    await committed(tx);
  }

  close() {
    if (this.closed) return;
    this.closed = true;
    this.parked.clear();
    this.idb.close();
  }

  async destroy() {
    this.close();
    await deleteIdb(rowStoreIdbName(this.name));
  }
}

export function deleteRowStore(name: string): Promise<void> {
  return deleteIdb(rowStoreIdbName(name));
}
