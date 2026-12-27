// Mere wrote its own encrypted storage for RxDB, and a mistake in it could
// lose records or return wrong search results. RxDB publishes tests that any
// storage must pass. This file makes those tests run against Mere's storage.
import type { RxStorageInstanceCreationParams } from 'rxdb';
import { getRxStorageMemory } from 'rxdb/plugins/storage-memory';
import { setConfig } from 'rxdb/plugins/test-utils';
import {
  getRxStorageEncryptedRows,
  type EncryptedRowsStorage,
} from '../src/storage/encryptedRowsStorage';
import { RowStore } from '../src/storage/rowStore';
import { installFakeBrowserStorage } from '../src/test-utils/fakeBrowserStorage';

installFakeBrowserStorage();
jest.setTimeout(30000);

const jestIt = globalThis.it;
globalThis.it = ((name: string, testBody: (this: unknown) => unknown) =>
  jestIt(
    name,
    () => testBody.call({ timeout: () => undefined }) as Promise<void>,
  )) as typeof jestIt;

function getStorage() {
  const storages = new Map<string, Promise<EncryptedRowsStorage>>();
  const openStorage = async (name: string): Promise<EncryptedRowsStorage> =>
    navigator.locks.request('open', async () =>
      getRxStorageEncryptedRows(await RowStore.open(name, 'password')),
    );
  return {
    name: 'encrypted-rows',
    rxdbVersion: getRxStorageMemory().rxdbVersion,
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    async createStorageInstance(
      params: RxStorageInstanceCreationParams<any, any>,
    ) {
      const name = params.databaseName;
      if (!storages.has(name)) storages.set(name, openStorage(name));
      return (await storages.get(name)!).createStorageInstance(params);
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
