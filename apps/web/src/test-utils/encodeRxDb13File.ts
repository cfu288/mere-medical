/* eslint-disable @typescript-eslint/no-explicit-any */

/** Keys in `collections` must include the schema version, such as `user_documents-0`. */
export async function encodeRxDb13File(
  password: string,
  collections: Record<string, any[]>,
) {
  const lokiDatabase = {
    collections: [
      ...Object.entries(collections).map(([name, data]) => ({
        name,
        data: data.map((doc, position) => ({
          ...doc,
          $loki: position + 1,
          meta: {},
        })),
      })),
      {
        name: '_rxdb_internal-0',
        data: Object.keys(collections).map((key) => ({
          key,
          context: 'collection',
        })),
      },
    ],
  };
  const salt = crypto.getRandomValues(new Uint8Array(16));
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const passwordMaterial = await crypto.subtle.importKey(
    'raw',
    new TextEncoder().encode(password),
    'PBKDF2',
    false,
    ['deriveKey'],
  );
  const key = await crypto.subtle.deriveKey(
    { name: 'PBKDF2', salt, iterations: 250_000, hash: 'SHA-256' },
    passwordMaterial,
    { name: 'AES-GCM', length: 256 },
    false,
    ['encrypt'],
  );
  const ciphertext = new Uint8Array(
    await crypto.subtle.encrypt(
      { name: 'AES-GCM', iv },
      key,
      new TextEncoder().encode(JSON.stringify(lokiDatabase)),
    ),
  );
  const bytes = new Uint8Array([...salt, ...iv, ...ciphertext]);
  return Buffer.from(bytes)
    .toString('base64')
    .replace(/\+/g, '_')
    .replace(/\//g, '-');
}
