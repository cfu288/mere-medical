import { committed, deleteIdb, request } from './idb';

/**
 * Encrypted records at rest: one IndexedDB row per document.
 *
 * Layout of the IndexedDB database `<name>-rows`:
 * - `meta`: the header (KDF parameters and the wrapped data key) and `seq`,
 *   the number of the last write.
 * - `rows`: `{ k, v, s }` per document. `k` is hex(HMAC(macKey, ns \0 id)),
 *   `v` is iv(12) || AES-GCM(encKey, JSON({ n, i, d }), aad = k), and `s` is
 *   the sequence number of the write that stored it, so other tabs can read
 *   what changed.
 * - `internal`: the same row shape for RxDB's own bookkeeping.
 *
 * The password derives a key (PBKDF2) that only unwraps a random data key;
 * HKDF splits that into the encryption key and the MAC key. A row that fails
 * to decrypt, or sits under a key it does not hash to, is damaged: a damaged
 * record is left out and counted, damaged bookkeeping stops the unlock.
 *
 * Record counts, row sizes and write order are visible on disk; ids, names
 * and contents are not.
 */
const ROW_FORMAT = 1;
const KDF_ITERATIONS = 600_000;

const enc = new TextEncoder();
const dec = new TextDecoder();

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
  /** iv(12) || AES-GCM(passwordKey, dataKey) */
  wrappedKey: Uint8Array;
};
type Row = { k: string; v: Uint8Array; s: number };

/** `ns` is `collection@schemaVersion`. */
export type RowDoc = { ns: string; id: string; doc: unknown };
export type RowStoreStats = { rows: number; damagedRecords: number };

export const rowStoreIdbName = (name: string) => `${name}-rows`;

const isInternal = (ns: string) => ns.startsWith('_rxdb_internal@');
const storeOf = (ns: string) => (isInternal(ns) ? 'internal' : 'rows');
const hex = (b: Uint8Array) =>
  Array.from(b, (x) => x.toString(16).padStart(2, '0')).join('');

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
      db.createObjectStore('meta');
      for (const store of ['rows', 'internal']) {
        db.createObjectStore(store, { keyPath: 'k' }).createIndex('s', 's');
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
    enc.encode(password),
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

async function seal(key: CryptoKey, plain: Uint8Array, aad?: Uint8Array) {
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const ct = new Uint8Array(
    await crypto.subtle.encrypt(
      {
        name: 'AES-GCM',
        iv,
        ...(aad ? { additionalData: aad as BufferSource } : {}),
      },
      key,
      plain as BufferSource,
    ),
  );
  const out = new Uint8Array(12 + ct.length);
  out.set(iv);
  out.set(ct, 12);
  return out;
}

async function unseal(key: CryptoKey, sealed: Uint8Array, aad?: Uint8Array) {
  return new Uint8Array(
    await crypto.subtle.decrypt(
      {
        name: 'AES-GCM',
        iv: sealed.subarray(0, 12) as BufferSource,
        ...(aad ? { additionalData: aad as BufferSource } : {}),
      },
      key,
      sealed.subarray(12) as BufferSource,
    ),
  );
}

async function subKeys(dataKey: Uint8Array) {
  const ikm = await crypto.subtle.importKey(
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
        info: enc.encode(info),
      },
      ikm,
      algorithm,
      false,
      usages,
    );
  return {
    encKey: await derive('mere-rows/enc', { name: 'AES-GCM', length: 256 }, [
      'encrypt',
      'decrypt',
    ]),
    macKey: await derive(
      'mere-rows/mac',
      { name: 'HMAC', hash: 'SHA-256', length: 256 },
      ['sign'],
    ),
  };
}

export class RowStore {
  closed = false;
  /** Set by the first write that failed after the disk may have changed; every later write is refused. */
  failed?: Error;
  /** The highest sequence number this tab has read or written. */
  seq = 0;
  readonly stats: RowStoreStats = { rows: 0, damagedRecords: 0 };
  /** Decrypted documents of namespaces no storage instance has taken yet. */
  private parked = new Map<string, Map<string, unknown>>();

  private constructor(
    readonly name: string,
    private idb: IDBDatabase,
    private encKey: CryptoKey,
    private macKey: CryptoKey,
  ) {}

  /**
   * Opens the store and decrypts every row. With `create`, makes a new store
   * when none exists; otherwise a missing store resolves to undefined.
   * @throws WrongPasswordError, DamagedDatabaseError
   */
  static async open(
    name: string,
    password: string,
    options: { create?: boolean } = {},
  ): Promise<RowStore | undefined> {
    const idb = await openIdb(rowStoreIdbName(name), !!options.create);
    if (!idb) return undefined;
    try {
      let header = (await request(
        idb.transaction('meta').objectStore('meta').get('header'),
      )) as Header | undefined;
      let dataKey: Uint8Array;
      if (!header) {
        if (!options.create) throw new Error(`${name} has no header`);
        dataKey = crypto.getRandomValues(new Uint8Array(32));
        const salt = crypto.getRandomValues(new Uint8Array(16));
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
        const tx = idb.transaction('meta', 'readwrite', {
          durability: 'strict',
        });
        tx.objectStore('meta').put(header, 'header');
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
      const { encKey, macKey } = await subKeys(dataKey);
      dataKey.fill(0);
      const store = new RowStore(name, idb, encKey, macKey);
      // Another tab deletes the database (under the app's exclusive lock): let go.
      idb.onversionchange = () => store.close();
      await store.load();
      return store;
    } catch (e) {
      idb.close();
      throw e;
    }
  }

  /**
   * Creates an empty store under another name that the same password
   * opens: it gets `source`'s header and keys.
   */
  static async createLike(source: RowStore, name: string): Promise<RowStore> {
    const idb = (await openIdb(rowStoreIdbName(name), true)) as IDBDatabase;
    try {
      const header = await request(
        source.idb.transaction('meta').objectStore('meta').get('header'),
      );
      const tx = idb.transaction('meta', 'readwrite', { durability: 'strict' });
      tx.objectStore('meta').put(header, 'header');
      await committed(tx);
      const store = new RowStore(name, idb, source.encKey, source.macKey);
      idb.onversionchange = () => store.close();
      await store.load();
      return store;
    } catch (e) {
      idb.close();
      throw e;
    }
  }

  private async load() {
    // The sequence first: a write made while the rows are read comes back in the first readSince().
    this.seq = await this.seqOnDisk();
    const internal = (await request(
      this.idb.transaction('internal').objectStore('internal').getAll(),
    )) as Row[];
    const damagedInternal = await this.decryptInto(internal);
    if (damagedInternal) throw new DamagedDatabaseError(damagedInternal);
    this.stats.rows = internal.length;
    // Pages keep the ciphertext and plaintext of the whole store from sitting in memory together.
    let last: string | undefined;
    for (;;) {
      const range =
        last === undefined ? undefined : IDBKeyRange.lowerBound(last, true);
      const page = (await request(
        this.idb.transaction('rows').objectStore('rows').getAll(range, 1000),
      )) as Row[];
      if (!page.length) break;
      last = page[page.length - 1].k;
      this.stats.rows += page.length;
      this.stats.damagedRecords += await this.decryptInto(page);
    }
  }

  /** Decrypts rows into `parked` (or `out`); returns how many were damaged. */
  private async decryptInto(rows: Row[], out?: RowDoc[]): Promise<number> {
    let damaged = 0;
    for (let i = 0; i < rows.length; i += 256) {
      await Promise.all(
        rows.slice(i, i + 256).map(async (row) => {
          try {
            const plain = await unseal(this.encKey, row.v, enc.encode(row.k));
            const { n, i: id, d } = JSON.parse(dec.decode(plain));
            if ((await this.rowKey(n, id)) !== row.k)
              throw new Error('row key mismatch');
            if (out) out.push({ ns: n, id, doc: d });
            else this.park(n, id, d);
          } catch {
            damaged++;
          }
        }),
      );
    }
    return damaged;
  }

  private async rowKey(ns: string, id: string) {
    const mac = await crypto.subtle.sign(
      'HMAC',
      this.macKey,
      enc.encode(`${ns}\u0000${id}`),
    );
    return hex(new Uint8Array(mac));
  }

  /** Keeps a document for a namespace that has no storage instance yet. */
  park(ns: string, id: string, doc: unknown) {
    let docs = this.parked.get(ns);
    if (!docs) this.parked.set(ns, (docs = new Map()));
    docs.set(id, doc);
  }

  /** Hands over, once, the documents waiting for a namespace's first storage instance. */
  take(ns: string): unknown[] {
    const docs = [...(this.parked.get(ns)?.values() ?? [])];
    this.parked.delete(ns);
    return docs;
  }

  async seqOnDisk(): Promise<number> {
    return (
      ((await request(
        this.idb.transaction('meta').objectStore('meta').get('seq'),
      )) as number | undefined) ?? 0
    );
  }

  /** Rows any tab wrote after `this.seq`, decrypted; advances `this.seq`. */
  async readSince(): Promise<RowDoc[]> {
    if (this.closed) throw new Error('row store closed');
    const range = IDBKeyRange.lowerBound(this.seq, true);
    const tx = this.idb.transaction(['meta', 'rows', 'internal']);
    const [internal, rows, seq] = await Promise.all([
      request(tx.objectStore('internal').index('s').getAll(range)) as Promise<
        Row[]
      >,
      request(tx.objectStore('rows').index('s').getAll(range)) as Promise<
        Row[]
      >,
      request(tx.objectStore('meta').get('seq')) as Promise<number | undefined>,
    ]);
    const out: RowDoc[] = [];
    this.stats.damagedRecords += await this.decryptInto(
      [...internal, ...rows],
      out,
    );
    this.seq = Math.max(this.seq, seq ?? 0);
    return out;
  }

  /**
   * Stores and deletes rows in one transaction and resolves after it commits.
   * Callers hold the cross-tab write lock and have read up to `seq` first.
   */
  async write(puts: RowDoc[], deletes: { ns: string; id: string }[] = []) {
    if (this.closed) throw new Error('row store closed');
    if (!puts.length && !deletes.length) return;
    const sealed = await Promise.all(
      puts.map(async (p) => {
        const k = await this.rowKey(p.ns, p.id);
        const plain = enc.encode(
          JSON.stringify({ n: p.ns, i: p.id, d: p.doc }),
        );
        return {
          store: storeOf(p.ns),
          k,
          v: await seal(this.encKey, plain, enc.encode(k)),
        };
      }),
    );
    const removed = await Promise.all(
      deletes.map(async (d) => ({
        store: storeOf(d.ns),
        k: await this.rowKey(d.ns, d.id),
      })),
    );
    // Strict: an acknowledged write must survive a crash, not only a tab close.
    const tx = this.idb.transaction(['meta', 'rows', 'internal'], 'readwrite', {
      durability: 'strict',
    });
    const meta = tx.objectStore('meta');
    let next = 0;
    meta.get('seq').onsuccess = (event) => {
      next =
        (((event.target as IDBRequest).result as number | undefined) ?? 0) + 1;
      for (const row of sealed)
        tx.objectStore(row.store).put({ k: row.k, v: row.v, s: next });
      for (const row of removed) tx.objectStore(row.store).delete(row.k);
      meta.put(next, 'seq');
    };
    await committed(tx);
    this.seq = next;
  }

  /** Earlier writes are on disk once this strict-durability write commits. */
  async flush() {
    const tx = this.idb.transaction('meta', 'readwrite', {
      durability: 'strict',
    });
    tx.objectStore('meta').put(Date.now(), 'flushed');
    await committed(tx);
  }

  close() {
    if (this.closed) return;
    this.closed = true;
    this.parked.clear();
    this.idb.close();
  }

  /** Closes and deletes the database with the header and every row. */
  async destroy() {
    this.close();
    await deleteIdb(rowStoreIdbName(this.name));
  }
}

/** Deletes a store. No tab may have it open. */
export function deleteRowStore(name: string): Promise<void> {
  return deleteIdb(rowStoreIdbName(name));
}
