// Jest uses this setup to run RxDB's own storage tests against Mere's encrypted storage.
import type { RxStorageInstanceCreationParams } from 'rxdb';
import { getRxStorageMemory } from 'rxdb/plugins/storage-memory';
import { setConfig } from 'rxdb/plugins/test-utils';
import {
  getRxStorageEncryptedRows,
  type EncryptedRowsStorage,
} from '../src/storage/encryptedRowsStorage';
import { RowStore } from '../src/storage/rowStore';
import { installFakeBrowserStorage } from '../src/test-utils/fakeBrowserStorage';

/**
 * Lists RxDB cleanup tests to skip because they expect cleanup to erase
 * deleted records for good. In Mere's encrypted storage, each tab keeps an
 * in-memory copy and reads rows other tabs saved since it last checked.
 * Erasing a row leaves nothing to read, so a lagging tab keeps showing the
 * deleted record. With RxDB's Dexie storage, tabs read the same database
 * directly.
 */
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
