/* eslint-disable @typescript-eslint/no-explicit-any */
// Reads documents from the previous Mere release (RxDB 13) directly from IndexedDB without
// loading RxDB 13 (unencrypted Dexie databases or encrypted LokiJS decrypted with the user's
// password), runs Mere's schema migration strategies to the current version, and never writes.

import { idbExists, openExisting } from '../idb';
import type { Access } from '../storageState';
import {
  LEGACY_DEXIE_INTERNAL_IDB,
  legacyDexieIdb,
  legacyLokiFile,
  lokiSignatureOf,
} from './names';

export type CollectionSpec = {
  schema: { version: number; primaryKey: any };
  migrationStrategies: Record<number, (doc: any) => any>;
};
export type LegacyBatch = { collection: string; docs: any[] };
export type LegacyStream = {
  batches: AsyncGenerator<LegacyBatch>;
  written: Record<string, number>;
  signature?: string;
};

export class LegacyPasswordError extends Error {
  constructor() {
    super('wrong password for the data from before the upgrade');
    this.name = 'LegacyPasswordError';
  }
}

const META_FIELDS = ['_rev', '_meta', '_attachments', '_deleted'];
const SYLVIE_PBKDF2_ITERATIONS = 250_000;

export function primaryOf(schema: CollectionSpec['schema'], doc: any): string {
  const pk = schema.primaryKey;
  if (typeof pk === 'string') return doc[pk];
  const get = (path: string) => path.split('.').reduce((o, k) => o?.[k], doc);
  return pk.fields.map(get).join(pk.separator);
}

export async function migrateDocument(
  spec: CollectionSpec,
  from: number,
  doc: any,
) {
  let d: any = structuredClone(doc);
  for (let v = from + 1; v <= spec.schema.version; v++) {
    const step = spec.migrationStrategies[v];
    if (!step) throw new Error(`missing migration strategy ${v}`);
    d = await step(d);
    if (d === null || d === undefined) return null;
  }
  for (const field of META_FIELDS) delete d[field];
  return d;
}

// RxDB 13 Dexie stored a field name that starts with "|" as "__".
function fromDexie(value: any): any {
  if (!value || typeof value !== 'object') return value;
  if (Array.isArray(value)) return value.map(fromDexie);
  const out: any = {};
  for (const [k, v] of Object.entries(value)) {
    const key = k
      .split('.')
      .map((part) => (part.startsWith('__') ? '|' + part.slice(2) : part))
      .join('.');
    out[key] = fromDexie(v);
  }
  return out;
}

async function* dexiePages(
  idbName: string,
  size: number,
): AsyncGenerator<any[]> {
  const db = await openExisting(idbName);
  try {
    if (!db.objectStoreNames.contains('docs')) return;
    let last: IDBValidKey | undefined;
    for (;;) {
      const range =
        last === undefined ? undefined : IDBKeyRange.lowerBound(last, true);
      const page = await new Promise<{ keys: IDBValidKey[]; values: any[] }>(
        (resolve, reject) => {
          const store = db.transaction('docs').objectStore('docs');
          const keys = store.getAllKeys(range, size);
          const values = store.getAll(range, size);
          values.onsuccess = () =>
            resolve({ keys: keys.result, values: values.result });
          values.onerror = () => reject(values.error);
        },
      );
      if (!page.values.length) return;
      last = page.keys[page.keys.length - 1];
      yield page.values.map(fromDexie).filter((d) => !d._deleted);
    }
  } finally {
    db.close();
  }
}

async function decryptLokiFile(
  password: string,
): Promise<{ loki: any; signature: string } | undefined> {
  const file = await legacyLokiFile();
  if (file === undefined) return undefined;
  if (!password) throw new LegacyPasswordError();
  // sylviejs swaps URL-safe base64 chars: "_" is "+" and "-" is "/".
  const binary = atob(file.replace(/_/g, '+').replace(/-/g, '/'));
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
  const base = await crypto.subtle.importKey(
    'raw',
    new TextEncoder().encode(password),
    'PBKDF2',
    false,
    ['deriveKey'],
  );
  const key = await crypto.subtle.deriveKey(
    {
      name: 'PBKDF2',
      salt: bytes.subarray(0, 16),
      iterations: SYLVIE_PBKDF2_ITERATIONS,
      hash: 'SHA-256',
    },
    base,
    { name: 'AES-GCM', length: 256 },
    false,
    ['decrypt'],
  );
  let plain: ArrayBuffer;
  try {
    plain = await crypto.subtle.decrypt(
      { name: 'AES-GCM', iv: bytes.subarray(16, 28) },
      key,
      bytes.subarray(28),
    );
  } catch {
    throw new LegacyPasswordError();
  }
  return {
    loki: JSON.parse(new TextDecoder().decode(plain)),
    signature: lokiSignatureOf(file),
  };
}

// Returns the collection versions listed in _rxdb_internal so Mere skips unlisted stores,
// which can hold removed docs.
async function listedVersions(loki: any | undefined) {
  let docs: any[] = [];
  if (loki) {
    docs =
      loki.collections.find((c: any) => c.name === '_rxdb_internal-0')?.data ??
      [];
  } else {
    if (!(await idbExists(LEGACY_DEXIE_INTERNAL_IDB))) return undefined;
    for await (const page of dexiePages(LEGACY_DEXIE_INTERNAL_IDB, 1000))
      docs.push(...page);
  }
  const listed = new Map<string, Set<number>>();
  for (const doc of docs) {
    const match = /^(.*)-(\d+)$/.exec(doc.key ?? '');
    if (doc.context !== 'collection' || doc._deleted || !match) continue;
    if (!listed.has(match[1])) listed.set(match[1], new Set());
    listed.get(match[1])!.add(Number(match[2]));
  }
  return listed.size ? listed : undefined;
}

export async function streamLegacy(
  access: Access,
  specs: Record<string, CollectionSpec>,
  batchSize = 500,
): Promise<LegacyStream> {
  const file =
    access.mode === 'encrypted'
      ? await decryptLokiFile(access.password)
      : undefined;
  const loki = file?.loki;
  if (access.mode === 'encrypted' && !loki)
    throw new Error('no encrypted data from before the upgrade');
  const listed = await listedVersions(loki);
  const plan: { name: string; spec: CollectionSpec; version: number }[] = [];
  for (const [name, spec] of Object.entries(specs)) {
    for (let version = spec.schema.version; version >= 0; version--) {
      if (listed && !listed.get(name)?.has(version)) continue;
      const present = loki
        ? loki.collections.some((c: any) => c.name === `${name}-${version}`)
        : await idbExists(legacyDexieIdb(name, version));
      if (present) plan.push({ name, spec, version });
    }
  }
  const written: Record<string, number> = {};

  async function* pagesOf(
    name: string,
    version: number,
  ): AsyncGenerator<any[]> {
    if (!loki)
      return yield* dexiePages(legacyDexieIdb(name, version), batchSize);
    const docs = loki.collections
      .find((c: any) => c.name === `${name}-${version}`)
      .data.filter((d: any) => !d._deleted)
      .map(({ $loki, meta, ...d }: any) => d)
      // Match RxDB 13's primary-key migration order so first-wins deduplication agrees.
      .sort((a: any, b: any) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
    for (let i = 0; i < docs.length; i += batchSize)
      yield docs.slice(i, i + batchSize);
  }

  async function* batches(): AsyncGenerator<LegacyBatch> {
    const seen = new Map<string, Set<string>>();
    for (const { name, spec, version } of plan) {
      const keys = seen.get(name) ?? seen.set(name, new Set()).get(name)!;
      for await (const page of pagesOf(name, version)) {
        const docs: any[] = [];
        for (const doc of page) {
          const migrated = await migrateDocument(spec, version, doc);
          if (!migrated) continue;
          const key = primaryOf(spec.schema, migrated);
          if (keys.has(key)) continue;
          keys.add(key);
          docs.push(migrated);
        }
        written[name] = (written[name] ?? 0) + docs.length;
        if (docs.length) yield { collection: name, docs };
      }
    }
  }
  return { batches: batches(), written, signature: file?.signature };
}
