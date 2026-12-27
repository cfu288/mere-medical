import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { useRxDb } from '../../../app/providers/RxDbProvider';
import { copyInto } from '../../../storage/copyInto';
import {
  closeDatabase,
  damagedRecords,
  destroyDatabase,
  flushDatabase,
  syncDatabase,
} from '../../../storage/database';
import {
  commitDatabase,
  createOtherModeDatabase,
  finishModeChange,
} from '../../../storage/openDatabase';
import { legacyStatus } from '../../../storage/recovery';
import { withExclusive } from '../../../storage/tabLock';
import {
  useLocalConfig,
  useUpdateLocalConfig,
} from '../../../app/providers/LocalConfigProvider';
import { PrivacyAndSecuritySettingsGroup } from './PrivacyAndSecuritySettingsGroup';

jest.mock('../../sync/SyncJobProvider', () => ({
  usePauseSyncJobs: () => async () => () => undefined,
}));
jest.mock('../../../app/providers/RxDbProvider');
jest.mock('../../../storage/database');
jest.mock('../../../storage/openDatabase');
jest.mock('../../../storage/copyInto');
jest.mock('../../../storage/tabLock');
jest.mock('../../../storage/recovery');
jest.mock('../../../app/providers/LocalConfigProvider');
jest.mock('../../../app/providers/UserProvider', () => ({
  useUser: () => ({ id: 'test-user' }),
}));
jest.mock('../../../app/providers/UserPreferencesProvider', () => ({
  useUserPreferences: () => ({ use_proxy: false }),
}));
jest.mock('../../../repositories/UserPreferencesRepository');
jest.mock('../../../shared/components/Modal', () => ({
  Modal: ({ open, children }: React.PropsWithChildren<{ open: boolean }>) =>
    open ? <div role="dialog">{children}</div> : null,
}));
jest.mock('../../../shared/components/ModalHeader', () => ({
  ModalHeader: ({ title }: { title: string }) => <h2>{title}</h2>,
}));

describe('encryption toggle', () => {
  let events: string[];
  let source: ReturnType<typeof makeDatabase>;
  let target: ReturnType<typeof makeDatabase>;
  let updateConfig: jest.Mock;

  function makeDatabase(name: string) {
    return {
      name,
      collections: {},
      $: { subscribe: () => ({ unsubscribe: () => undefined }) },
      remove: jest.fn(async () => {
        events.push(`remove-${name}`);
      }),
    };
  }

  beforeEach(() => {
    globalThis.IS_DEMO = 'disabled';
    jest.clearAllMocks();
    jest.useFakeTimers();
    events = [];
    source = makeDatabase('source');
    target = makeDatabase('target');
    updateConfig = jest.fn(() => events.push('config'));
    jest.mocked(useRxDb).mockReturnValue(source as never);
    jest.mocked(useUpdateLocalConfig).mockReturnValue(updateConfig);
    jest.mocked(withExclusive).mockImplementation((operation) => operation());
    jest.mocked(damagedRecords).mockReturnValue(0);
    jest.mocked(legacyStatus).mockResolvedValue({
      exists: true,
      unprotected: false,
    });
    jest.mocked(syncDatabase).mockImplementation(async () => {
      events.push('sync');
    });
    jest.mocked(createOtherModeDatabase).mockImplementation(async () => {
      events.push('create');
      return target as never;
    });
    jest.mocked(copyInto).mockImplementation(async () => events.push('copy'));
    jest.mocked(flushDatabase).mockImplementation(async () => {
      events.push('flush');
    });
    jest.mocked(commitDatabase).mockImplementation(async (selected) => {
      events.push(`commit-${(selected as unknown as typeof target).name}`);
    });
    jest.mocked(finishModeChange).mockImplementation(async () => {
      events.push('finish');
    });
    jest
      .mocked(destroyDatabase)
      .mockImplementation((db) => (db as unknown as typeof source).remove());
    jest.spyOn(console, 'error').mockImplementation(() => undefined);
  });

  afterEach(() => {
    jest.restoreAllMocks();
    jest.useRealTimers();
  });

  async function toggle(encrypted: boolean) {
    jest.mocked(useLocalConfig).mockReturnValue({
      use_encrypted_database: encrypted,
    });
    const view = render(<PrivacyAndSecuritySettingsGroup />);
    fireEvent.click(
      screen.getByRole('switch', {
        name: 'Enable encrypted storage with password protection',
      }),
    );
    if (!encrypted) {
      fireEvent.change(screen.getByLabelText('Password'), {
        target: { value: 'test-password' },
      });
    }
    fireEvent.click(
      screen.getByRole('button', {
        name: encrypted ? 'Remove Password' : 'Set Password',
      }),
    );
    return view;
  }

  it('is disabled in the demo, which never keeps a password', () => {
    globalThis.IS_DEMO = 'enabled';
    jest.mocked(useLocalConfig).mockReturnValue({
      use_encrypted_database: false,
    });
    render(<PrivacyAndSecuritySettingsGroup />);

    expect(
      screen
        .getByRole('switch', { name: /encrypted storage/i })
        .hasAttribute('disabled'),
    ).toBe(true);
  });

  it('runs the change while every other tab stands still', async () => {
    await toggle(false);
    await waitFor(() => expect(updateConfig).toHaveBeenCalled());
    expect(withExclusive).toHaveBeenCalledTimes(1);
  });

  it("reads other tabs' last writes first, and selects the copy only after it is flushed (#449.3)", async () => {
    await toggle(false);
    await waitFor(() => expect(updateConfig).toHaveBeenCalled());
    expect(createOtherModeDatabase).toHaveBeenCalledWith({
      mode: 'encrypted',
      password: 'test-password',
    });
    expect(events).toEqual([
      'sync',
      'create',
      'copy',
      'flush',
      'commit-target',
      'config',
      'finish',
    ]);
  });

  it('has the copy checked and the source deleted before it reports success', async () => {
    await toggle(true);
    await waitFor(() => expect(updateConfig).toHaveBeenCalled());
    expect(createOtherModeDatabase).toHaveBeenCalledWith({ mode: 'plain' });
    expect(updateConfig).toHaveBeenCalledWith({
      use_encrypted_database: false,
    });
    await waitFor(() =>
      expect(events.slice(-3)).toEqual(['commit-target', 'config', 'finish']),
    );
    expect(source.remove).not.toHaveBeenCalled();
  });

  it.each([true, false])(
    'keeps the source and mode when a stage before the commit fails (source encrypted: %s)',
    async (encrypted) => {
      for (const stage of [
        createOtherModeDatabase,
        copyInto,
        flushDatabase,
        commitDatabase,
      ]) {
        jest.mocked(stage as jest.Mock).mockRejectedValueOnce(new Error());
        const view = await toggle(encrypted);
        await waitFor(() => expect(screen.getByRole('alert')).toBeTruthy());
        expect(screen.getByRole('alert').textContent).toMatch(
          /Couldn.t (turn on|remove) password protection/,
        );
        expect(updateConfig).not.toHaveBeenCalled();
        expect(source.remove).not.toHaveBeenCalled();
        view.unmount();
      }
      expect(target.remove).toHaveBeenCalledTimes(3);
    },
  );

  it('says so when the check undid the change', async () => {
    const lost = Object.assign(new Error(), { name: 'ModeChangeLostError' });
    jest.mocked(finishModeChange).mockRejectedValueOnce(lost);
    await toggle(false);
    await waitFor(() => expect(screen.getByRole('alert')).toBeTruthy());
    expect(screen.getByRole('alert').textContent).toMatch(
      /Couldn.t turn on password protection/,
    );
    expect(updateConfig).toHaveBeenLastCalledWith({
      use_encrypted_database: false,
    });
    expect(target.remove).not.toHaveBeenCalled();
  });

  it('warns about the unprotected copy when it could not be deleted', async () => {
    jest.mocked(finishModeChange).mockRejectedValueOnce(new Error());
    await toggle(false);
    await waitFor(() => expect(screen.getByRole('alert')).toBeTruthy());
    expect(screen.getByRole('alert').textContent).toMatch(
      /unprotected copy of your records may still be on this device/,
    );
  });

  it('refuses while the database has records it could not read', async () => {
    jest.mocked(damagedRecords).mockReturnValue(2);
    await toggle(true);
    await waitFor(() => expect(screen.getByRole('alert')).toBeTruthy());
    expect(screen.getByRole('alert').textContent).toMatch(/could not be read/);
    expect(withExclusive).not.toHaveBeenCalled();

    jest.mocked(damagedRecords).mockReturnValue(0);
    fireEvent.click(screen.getByRole('button', { name: 'Remove Password' }));
    await waitFor(() => expect(commitDatabase).toHaveBeenCalledTimes(1));
  });

  it('refuses to encrypt while the old copy holds changes made after the update', async () => {
    jest.mocked(legacyStatus).mockResolvedValue({
      exists: true,
      uncopiedMode: 'plain',
      unprotected: false,
    });
    await toggle(false);
    await waitFor(() => expect(screen.getByRole('alert')).toBeTruthy());
    expect(screen.getByRole('alert').textContent).toMatch(
      /Records from before the update/,
    );
    expect(createOtherModeDatabase).not.toHaveBeenCalled();
  });

  it('does not report success while the old copy is still readable', async () => {
    const status = { exists: true };
    jest
      .mocked(legacyStatus)
      .mockResolvedValueOnce({ ...status, unprotected: false })
      .mockResolvedValue({ ...status, unprotected: true });
    await toggle(false);
    await waitFor(() => expect(screen.getByRole('alert')).toBeTruthy());
    expect(screen.getByRole('alert').textContent).toMatch(
      /unprotected copy of your records may still be on this device/,
    );
  });

  it('gives up when a record changes in this tab while the copy is compared', async () => {
    let onChange = () => undefined as void;
    Object.assign(source, {
      $: {
        subscribe: (fn: () => void) => {
          onChange = fn;
          return { unsubscribe: () => undefined };
        },
      },
    });
    jest.mocked(closeDatabase).mockImplementation(async () => onChange());
    await toggle(false);
    await waitFor(() => expect(screen.getByRole('alert')).toBeTruthy());
    expect(commitDatabase).not.toHaveBeenCalled();
    expect(updateConfig).not.toHaveBeenCalled();
    expect(screen.getByRole('button', { name: 'Reload Mere' })).toBeTruthy();
  });

  it('changes nothing when another tab does not let go', async () => {
    jest
      .mocked(withExclusive)
      .mockRejectedValue(
        Object.assign(new Error(), { name: 'OtherTabsOpenError' }),
      );
    await toggle(false);
    await waitFor(() => expect(screen.getByRole('alert')).toBeTruthy());
    expect(screen.getByRole('alert').textContent).toMatch(
      /Close other Mere tabs/,
    );
    expect(createOtherModeDatabase).not.toHaveBeenCalled();
    expect(source.remove).not.toHaveBeenCalled();
  });

  it('keeps the committed target selected if saving the setting fails (#449.1)', async () => {
    updateConfig.mockImplementation(() => {
      throw new Error('Storage unavailable');
    });
    await toggle(true);
    await waitFor(() => expect(screen.getByRole('alert')).toBeTruthy());
    expect(commitDatabase).toHaveBeenCalledTimes(1);
    expect(target.remove).not.toHaveBeenCalled();
    expect(screen.getByRole('button', { name: 'Reload Mere' })).toBeTruthy();
  });

  it('requires a reload if an incomplete target cannot be cleaned up', async () => {
    jest.mocked(copyInto).mockRejectedValue(new Error());
    target.remove.mockRejectedValue(new Error());
    await toggle(false);
    await waitFor(() => expect(screen.getByRole('alert')).toBeTruthy());
    expect(updateConfig).not.toHaveBeenCalled();
    expect(source.remove).not.toHaveBeenCalled();
    expect(screen.getByRole('alert').textContent).toMatch(
      /Reload Mere before you try again/,
    );
    expect(screen.getByRole('button', { name: 'Reload Mere' })).toBeTruthy();
  });

  it('allows a retry after discarding a failed migration (#449.2)', async () => {
    jest.mocked(copyInto).mockRejectedValueOnce(new Error());
    await toggle(false);
    await waitFor(() => expect(screen.getByRole('alert')).toBeTruthy());
    fireEvent.click(screen.getByRole('button', { name: 'Set Password' }));
    await waitFor(() => expect(updateConfig).toHaveBeenCalled());
    expect(createOtherModeDatabase).toHaveBeenCalledTimes(2);
    expect(updateConfig).toHaveBeenCalledTimes(1);
  });
});
