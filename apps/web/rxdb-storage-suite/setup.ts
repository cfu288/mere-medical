// Runs RxDB's own storage tests against the encrypted storage.
import type { RxStorageInstanceCreationParams } from 'rxdb';
import { getRxStorageMemory } from 'rxdb/plugins/storage-memory';
import { setConfig } from 'rxdb/plugins/test-utils';
import {
  getRxStorageEncryptedRows,
  type EncryptedRowsStorage,
} from '../src/app/providers/storage/encryptedRowsStorage';
import { RowStore } from '../src/app/providers/storage/rowStore';
import { installFakeBrowserStorage } from '../src/test-utils/fakeBrowserStorage';

// Encrypted storage keeps deleted records on purpose so other tabs learn of deletions.
const NOT_SUPPORTED = [
  'should have cleaned up the deleted document',
  'should clean up all deleted documents when multiple are deleted',
];

installFakeBrowserStorage();
jest.setTimeout(30000);

const jestIt = globalThis.it;
globalThis.it = ((name: string, fn: (this: unknown) => unknown) =>
  (NOT_SUPPORTED.includes(name) ? jestIt.skip : jestIt)(
    name,
    () => fn.call({ timeout: () => undefined }) as Promise<void>,
  )) as typeof jestIt;

function getStorage() {
  const opened = new Map<string, Promise<EncryptedRowsStorage>>();
  const open = async (name: string): Promise<EncryptedRowsStorage> =>
    navigator.locks.request('open', async () =>
      getRxStorageEncryptedRows(
        (await RowStore.open(name, 'password', { create: true })) as RowStore,
      ),
    );
  return {
    name: 'encrypted-rows',
    rxdbVersion: getRxStorageMemory().rxdbVersion,
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    async createStorageInstance(
      params: RxStorageInstanceCreationParams<any, any>,
    ) {
      const name = params.databaseName;
      if (!opened.has(name)) opened.set(name, open(name));
      return (await opened.get(name)!).createStorageInstance(params);
    },
  };
}

const config = {
  storage: {
    name: 'encrypted-rows',
    getStorage,
    getPersistentStorage: getStorage,
    hasPersistence: true,
    hasMultiInstance: true,
    hasAttachments: false,
    hasEncryption: false,
  },
};
// eslint-disable-next-line @typescript-eslint/no-explicit-any
setConfig(config as any);
export default config;
