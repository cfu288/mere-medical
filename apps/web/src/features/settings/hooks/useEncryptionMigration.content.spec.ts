import { act, renderHook } from '@testing-library/react';
import { useRxDb } from '../../../app/providers/RxDbProvider';
import { copyInto } from '../../../storage/copyInto';
import {
  createOtherModeDatabase,
  switchToDatabase,
} from '../../../storage/openDatabase';
import { getRxDb13Copies } from '../../../storage/recovery';
import {
  cleanupTestDatabase,
  createTestDatabase,
} from '../../../test-utils/createTestDatabase';
import { installFakeBrowserStorage } from '../../../test-utils/fakeBrowserStorage';
import { useEncryptionMigration } from './useEncryptionMigration';

jest.mock('../../../app/providers/RxDbProvider');
jest.mock('../../../storage/openDatabase');
jest.mock('../../../storage/recovery');
jest.mock('../../../storage/copyInto', () => {
  const actual = jest.requireActual('../../../storage/copyInto');
  return { ...actual, copyInto: jest.fn(actual.copyInto) };
});
jest.mock('../../sync/SyncJobProvider', () => ({
  useRunWithSyncPaused: () => (operation: () => unknown) => operation(),
}));

it('if a record changes after it was copied, then the database is not switched and an error is shown', async () => {
  installFakeBrowserStorage();
  jest.spyOn(console, 'error').mockImplementation(() => undefined);
  const source = await createTestDatabase();
  const target = await createTestDatabase();
  await source.user_preferences.insert({
    id: 'user-a',
    user_id: 'user-a',
    use_proxy: false,
  });
  jest.mocked(useRxDb).mockReturnValue(source);
  jest.mocked(createOtherModeDatabase).mockResolvedValue(target);
  jest.mocked(getRxDb13Copies).mockResolvedValue([]);
  let copiedCount = 0;
  const realCopyInto = jest.mocked(copyInto).getMockImplementation();
  jest.mocked(copyInto).mockImplementationOnce(async (...args) => {
    copiedCount = await realCopyInto!(...args);
    const record = await source.user_preferences.findOne('user-a').exec();
    await record?.incrementalPatch({ use_proxy: true });
    return copiedCount;
  });
  const { result } = renderHook(() => useEncryptionMigration(jest.fn()));

  await act(() =>
    result.current.migrate({ mode: 'encrypted', password: 'password' }),
  );

  expect(copiedCount).toBe(1);
  expect(switchToDatabase).not.toHaveBeenCalled();
  expect(result.current.error).toMatch(/Your records weren't changed/);
  await cleanupTestDatabase(source);
});
