/* eslint-disable @typescript-eslint/no-explicit-any */
// RxDB 17 refuses to open an RxDB 13 database. Even a failed attempt to open
// one with RxDB 17's newer Dexie version can alter the stored data so that the
// old release can no longer open it. This file reads records directly from
// IndexedDB without writing and migrates each record to the current schema
// version.

import type { CollectionSpec } from '../collections';
import type { CopyBatch } from '../copyInto';
import { idbExists, openExistingIdb } from '../idb';
import { migrateDocuments } from '../migrateDocuments';
import type { DatabaseCredentials } from '../storageState';
import {
  RXDB13_DEXIE_INTERNAL_IDB,
  RXDB13_DOCS_STORE,
  rxDb13DexieIdb,
  rxDb13LokiFile,
  rxDb13LokiSignatureOf,
} from './names';

/**
 * Streams migrated RxDB 13 records during a database upgrade. Its signature
 * identifies the encrypted file so callers can detect a later save by an old
 * tab; unencrypted reads omit it.
 */
export type RxDb13Stream = {
  batches: AsyncGenerator<CopyBatch>;
  signature?: string;
};

export class RxDb13PasswordError extends Error {
  constructor() {
    super('wrong password for the data from before the upgrade');
    this.name = 'RxDb13PasswordError';
  }
}

const SYLVIE_PBKDF2_ITERATIONS = 250_000;
const SYLVIE_SALT_BYTES = 16;
const SYLVIE_IV_BYTES = 12;
const SYLVIE_HEADER_BYTES = SYLVIE_SALT_BYTES + SYLVIE_IV_BYTES;
const LOKI_INTERNAL_COLLECTION = '_rxdb_internal-0';
const INTERNAL_PAGE_SIZE = 1000;
const COPY_BATCH_SIZE = 500;

// RxDB 13 Dexie encoded a leading "|" in a field name or segment as "__".
function restoreDexieFieldNames(value: any): any {
  if (!value || typeof value !== 'object') {
    return value;
  }
  if (Array.isArray(value)) {
    return value.map(restoreDexieFieldNames);
  }
  const restored: any = {};
  for (const [storedName, fieldValue] of Object.entries(value)) {
    const name = storedName
      .split('.')
      .map((part) => (part.startsWith('__') ? '|' + part.slice(2) : part))
      .join('.');
    restored[name] = restoreDexieFieldNames(fieldValue);
  }
  return restored;
}

async function* dexiePages(
  idbName: string,
  size: number,
): AsyncGenerator<any[]> {
  const db = await openExistingIdb(idbName);
  if (!db) {
    return;
  }
  try {
    if (!db.objectStoreNames.contains(RXDB13_DOCS_STORE)) {
      return;
    }
    let last: IDBValidKey | undefined;
    for (;;) {
      const range =
        last === undefined ? undefined : IDBKeyRange.lowerBound(last, true);
      const page = await new Promise<{ keys: IDBValidKey[]; values: any[] }>(
        (resolve, reject) => {
          const store = db
            .transaction(RXDB13_DOCS_STORE)
            .objectStore(RXDB13_DOCS_STORE);
          const keys = store.getAllKeys(range, size);
          const values = store.getAll(range, size);
          values.onsuccess = () =>
            resolve({ keys: keys.result, values: values.result });
          values.onerror = () => reject(values.error);
        },
      );
      if (!page.values.length) {
        return;
      }
      last = page.keys[page.keys.length - 1];
      yield page.values
        .map(restoreDexieFieldNames)
        .filter((doc) => !doc._deleted);
    }
  } finally {
    db.close();
  }
}

async function decryptLokiFile(
  password: string,
): Promise<{ loki: any; signature: string } | undefined> {
  const file = await rxDb13LokiFile();
  if (file === undefined) {
    return undefined;
  }
  if (!password) {
    throw new RxDb13PasswordError();
  }
  // sylviejs swaps URL-safe base64 characters: "_" is "+" and "-" is "/".
  const binary = atob(file.replace(/_/g, '+').replace(/-/g, '/'));
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) {
    bytes[i] = binary.charCodeAt(i);
  }
  const passwordMaterial = await crypto.subtle.importKey(
    'raw',
    new TextEncoder().encode(password),
    'PBKDF2',
    false,
    ['deriveKey'],
  );
  const key = await crypto.subtle.deriveKey(
    {
      name: 'PBKDF2',
      salt: bytes.subarray(0, SYLVIE_SALT_BYTES),
      iterations: SYLVIE_PBKDF2_ITERATIONS,
      hash: 'SHA-256',
    },
    passwordMaterial,
    { name: 'AES-GCM', length: 256 },
    false,
    ['decrypt'],
  );
  let plain: ArrayBuffer;
  try {
    plain = await crypto.subtle.decrypt(
      {
        name: 'AES-GCM',
        iv: bytes.subarray(SYLVIE_SALT_BYTES, SYLVIE_HEADER_BYTES),
      },
      key,
      bytes.subarray(SYLVIE_HEADER_BYTES),
    );
  } catch {
    throw new RxDb13PasswordError();
  }
  return {
    loki: JSON.parse(new TextDecoder().decode(plain)),
    signature: rxDb13LokiSignatureOf(file),
  };
}

// Reads active collection versions from _rxdb_internal. Callers skip unlisted
// stores because they can contain removed documents.
async function listedVersions(loki: any | undefined) {
  let docs: any[] = [];
  if (loki) {
    docs =
      loki.collections.find(
        (collection: any) => collection.name === LOKI_INTERNAL_COLLECTION,
      )?.data ?? [];
  } else {
    if (!(await idbExists(RXDB13_DEXIE_INTERNAL_IDB))) {
      return undefined;
    }
    for await (const page of dexiePages(
      RXDB13_DEXIE_INTERNAL_IDB,
      INTERNAL_PAGE_SIZE,
    )) {
      docs.push(...page);
    }
  }
  const listed = docs
    .filter((doc) => doc.context === 'collection' && !doc._deleted)
    .map((doc) => doc.key);
  return listed.length ? new Set(listed) : undefined;
}

/**
 * Reads the RxDB 13 records and brings them up to date without changing the old
 * data, so the update can run again if it fails. It returns them in batches so
 * the copy can check and report progress as it goes. Throws
 * `RxDb13PasswordError` if the password is wrong.
 */
export async function streamRxDb13Records(
  credentials: DatabaseCredentials,
  specs: Record<string, CollectionSpec>,
  batchSize = COPY_BATCH_SIZE,
): Promise<RxDb13Stream> {
  const file =
    credentials.mode === 'encrypted'
      ? await decryptLokiFile(credentials.password)
      : undefined;
  const loki = file?.loki;
  if (credentials.mode === 'encrypted' && !loki) {
    throw new Error('no encrypted data from before the upgrade');
  }
  const listed = await listedVersions(loki);
  const plan: { name: string; spec: CollectionSpec; version: number }[] = [];
  for (const [name, spec] of Object.entries(specs)) {
    for (let version = spec.schema.version; version >= 0; version--) {
      if (listed && !listed.has(`${name}-${version}`)) {
        continue;
      }
      const present = loki
        ? loki.collections.some(
            (collection: any) => collection.name === `${name}-${version}`,
          )
        : await idbExists(rxDb13DexieIdb(name, version));
      if (present) {
        plan.push({ name, spec, version });
      }
    }
  }

  async function* pagesOf(
    name: string,
    version: number,
  ): AsyncGenerator<any[]> {
    if (!loki) {
      return yield* dexiePages(rxDb13DexieIdb(name, version), batchSize);
    }
    const docs = loki.collections
      .find((collection: any) => collection.name === `${name}-${version}`)
      .data.filter((doc: any) => !doc._deleted)
      .map(({ $loki, meta, ...doc }: any) => doc)
      // RxDB 13 migrated records in ascending ID order. Matching that order
      // ensures first-wins deduplication keeps the same record.
      .sort((left: any, right: any) =>
        left.id < right.id ? -1 : left.id > right.id ? 1 : 0,
      );
    for (let i = 0; i < docs.length; i += batchSize) {
      yield docs.slice(i, i + batchSize);
    }
  }

  async function* batches(): AsyncGenerator<CopyBatch> {
    const seen = new Map<string, Set<string>>();
    for (const { name, spec, version } of plan) {
      const keys = seen.get(name) ?? seen.set(name, new Set()).get(name)!;
      for await (const page of pagesOf(name, version)) {
        const docs = await migrateDocuments(spec, version, page, keys);
        if (docs.length) {
          yield { collection: name, docs };
        }
      }
    }
  }
  return {
    batches: batches(),
    signature: file?.signature,
  };
}
