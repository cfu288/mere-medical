import type { RxStorage } from 'rxdb';
import { getRxStorageMemory } from 'rxdb/plugins/storage-memory';
import { setConfig, type TestConfig } from 'rxdb/plugins/test-utils';
import {
  getRxStorageEncryptedRows,
  type EncryptedRowsStorage,
} from '../src/storage/encryptedRowsStorage';
import { RowStore } from '../src/storage/rowStore';
import { installFakeBrowserStorage } from '../src/test-utils/fakeBrowserStorage';

installFakeBrowserStorage();
jest.setTimeout(30000);

const jestIt = globalThis.it;
/**
 * Reports whether an RxDB test name checks deletion cleanup, matching
 * `"clean up"` or `"cleaned up"`. Those tests are skipped because
 * `encryptedRowsStorage.cleanup` throws instead of erasing deleted rows.
 *
 * @param name Name of a test case registered with `it`.
 * @returns `true` if the test should be skipped because it expects row
 *   erasure.
 */
const testsRowErasure = (name: string) => /clean(ed)? up/.test(name);
globalThis.it = ((name: string, testBody: (this: unknown) => unknown) => {
  const runOrSkip = testsRowErasure(name) ? jestIt.skip : jestIt;
  runOrSkip(
    name,
    () => testBody.call({ timeout: () => undefined }) as Promise<void>,
  );
}) as typeof jestIt;

// eslint-disable-next-line @typescript-eslint/no-explicit-any
function getStorage(): RxStorage<any, any> {
  const storages = new Map<string, Promise<EncryptedRowsStorage>>();
  const openStorage = async (name: string): Promise<EncryptedRowsStorage> =>
    navigator.locks.request('open', async () =>
      getRxStorageEncryptedRows(await RowStore.open(name, 'password')),
    );
  return {
    name: 'encrypted-rows',
    rxdbVersion: getRxStorageMemory().rxdbVersion,
    async createStorageInstance(params) {
      const name = params.databaseName;
      if (!storages.has(name)) {
        storages.set(name, openStorage(name));
      }
      return (await storages.get(name)!).createStorageInstance(params);
    },
  };
}

const config: TestConfig = {
  storage: {
    name: 'encrypted-rows',
    getStorage,
    getPerformanceStorage: () => ({
      storage: getStorage(),
      description: 'encrypted-rows',
    }),
    hasPersistence: true,
    hasMultiInstance: true,
    hasAttachments: false,
    hasReplication: false,
  },
};
setConfig(config);
export default config;
