import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { useRxDb } from '../../../app/providers/RxDbProvider';
import { copyInto } from '../../../storage/copyInto';
import {
  closeDatabase,
  damagedRecordCount,
  destroyDatabase,
  flushDatabase,
  isEncrypted,
  syncDatabase,
} from '../../../storage/database';
import {
  switchToDatabase,
  createOtherModeDatabase,
  finishModeChange,
} from '../../../storage/openDatabase';
import { getRxDb13DatabaseStatus } from '../../../storage/recovery';
import { withExclusiveTabLock } from '../../../storage/tabLock';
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
    jest.mocked(useRxDb).mockReturnValue(source as never);
    jest
      .mocked(withExclusiveTabLock)
      .mockImplementation((operation) => operation());
    jest.mocked(damagedRecordCount).mockReturnValue(0);
    jest.mocked(getRxDb13DatabaseStatus).mockResolvedValue({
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
    jest.mocked(switchToDatabase).mockImplementation(async (selected) => {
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
    jest.mocked(isEncrypted).mockReturnValue(encrypted);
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

  it('if demo mode is enabled, then the encrypted storage switch is disabled', () => {
    globalThis.IS_DEMO = 'enabled';
    jest.mocked(isEncrypted).mockReturnValue(false);
    render(<PrivacyAndSecuritySettingsGroup />);

    expect(
      screen
        .getByRole('switch', { name: /encrypted storage/i })
        .hasAttribute('disabled'),
    ).toBe(true);
  });

  it('when a user toggles encryption, the mode change runs under an exclusive tab lock', async () => {
    await toggle(false);
    await waitFor(() => expect(finishModeChange).toHaveBeenCalled());
    expect(withExclusiveTabLock).toHaveBeenCalledTimes(1);
  });

  it('when a user enables encryption, the migration syncs first and commits only after flushing (#449.3)', async () => {
    await toggle(false);
    await waitFor(() => expect(finishModeChange).toHaveBeenCalled());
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
      'finish',
    ]);
  });

  it('when a user removes the password, then the plain target commits before cleanup runs', async () => {
    await toggle(true);
    await waitFor(() => expect(finishModeChange).toHaveBeenCalled());
    expect(createOtherModeDatabase).toHaveBeenCalledWith({ mode: 'plain' });
    await waitFor(() =>
      expect(events.slice(-3)).toEqual(['flush', 'commit-target', 'finish']),
    );
    expect(source.remove).not.toHaveBeenCalled();
  });

  it.each([true, false])(
    'if a migration stage fails up to commit when encrypted is %s, then the source is kept and an alert is shown',
    async (encrypted) => {
      for (const stage of [
        createOtherModeDatabase,
        copyInto,
        flushDatabase,
        switchToDatabase,
      ]) {
        jest.mocked(stage as jest.Mock).mockRejectedValueOnce(new Error());
        const view = await toggle(encrypted);
        await waitFor(() => expect(screen.getByRole('alert')).toBeTruthy());
        expect(screen.getByRole('alert').textContent).toMatch(
          /Couldn.t (turn on|remove) password protection/,
        );
        expect(finishModeChange).not.toHaveBeenCalled();
        expect(source.remove).not.toHaveBeenCalled();
        view.unmount();
      }
      expect(target.remove).toHaveBeenCalledTimes(3);
    },
  );

  it('if ModeChangeLostError is thrown during cleanup, then an alert is shown and the target is kept', async () => {
    const lost = Object.assign(new Error(), { name: 'ModeChangeLostError' });
    jest.mocked(finishModeChange).mockRejectedValueOnce(lost);
    await toggle(false);
    await waitFor(() => expect(screen.getByRole('alert')).toBeTruthy());
    expect(screen.getByRole('alert').textContent).toMatch(
      /Couldn.t turn on password protection/,
    );
    expect(target.remove).not.toHaveBeenCalled();
  });

  it('if cleanup fails after enabling encryption, then an alert warns about the unprotected copy', async () => {
    jest.mocked(finishModeChange).mockRejectedValueOnce(new Error());
    await toggle(false);
    await waitFor(() => expect(screen.getByRole('alert')).toBeTruthy());
    expect(screen.getByRole('alert').textContent).toMatch(
      /unprotected copy of your records may still be on this device/,
    );
  });

  it('if the database has unreadable records, then the migration is blocked until none remain', async () => {
    jest.mocked(damagedRecordCount).mockReturnValue(2);
    await toggle(true);
    await waitFor(() => expect(screen.getByRole('alert')).toBeTruthy());
    expect(screen.getByRole('alert').textContent).toMatch(/could not be read/);
    expect(withExclusiveTabLock).not.toHaveBeenCalled();

    jest.mocked(damagedRecordCount).mockReturnValue(0);
    fireEvent.click(screen.getByRole('button', { name: 'Remove Password' }));
    await waitFor(() => expect(switchToDatabase).toHaveBeenCalledTimes(1));
  });

  it('if the RxDB 13 database has uncopied plain records, then encryption is blocked with an alert', async () => {
    jest.mocked(getRxDb13DatabaseStatus).mockResolvedValue({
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

  it('if the RxDB 13 database remains unprotected after encryption, then an alert warns the user', async () => {
    const status = { exists: true };
    jest
      .mocked(getRxDb13DatabaseStatus)
      .mockResolvedValueOnce({ ...status, unprotected: false })
      .mockResolvedValue({ ...status, unprotected: true });
    await toggle(false);
    await waitFor(() => expect(screen.getByRole('alert')).toBeTruthy());
    expect(screen.getByRole('alert').textContent).toMatch(
      /unprotected copy of your records may still be on this device/,
    );
  });

  it('if a record changes in this tab during migration, then the change aborts and prompts to reload', async () => {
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
    expect(switchToDatabase).not.toHaveBeenCalled();
    expect(finishModeChange).not.toHaveBeenCalled();
    expect(screen.getByRole('button', { name: 'Reload Mere' })).toBeTruthy();
  });

  it('if another tab holds the database lock, then an alert is shown and nothing is changed', async () => {
    jest
      .mocked(withExclusiveTabLock)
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

  it('if cleanup fails after commit, then the target is kept and reload is shown (#449.1)', async () => {
    jest.mocked(finishModeChange).mockRejectedValueOnce(new Error());
    await toggle(true);
    await waitFor(() => expect(screen.getByRole('alert')).toBeTruthy());
    expect(switchToDatabase).toHaveBeenCalledTimes(1);
    expect(target.remove).not.toHaveBeenCalled();
    expect(screen.getByRole('button', { name: 'Reload Mere' })).toBeTruthy();
  });

  it('requires a reload if an incomplete target cannot be cleaned up', async () => {
    jest.mocked(copyInto).mockRejectedValue(new Error());
    target.remove.mockRejectedValue(new Error());
    await toggle(false);
    await waitFor(() => expect(screen.getByRole('alert')).toBeTruthy());
    expect(finishModeChange).not.toHaveBeenCalled();
    expect(source.remove).not.toHaveBeenCalled();
    expect(screen.getByRole('alert').textContent).toMatch(
      /Reload Mere before you try again/,
    );
    expect(screen.getByRole('button', { name: 'Reload Mere' })).toBeTruthy();
  });

  it('when a user retries after a failed migration is discarded, then the second attempt succeeds (#449.2)', async () => {
    jest.mocked(copyInto).mockRejectedValueOnce(new Error());
    await toggle(false);
    await waitFor(() => expect(screen.getByRole('alert')).toBeTruthy());
    fireEvent.click(screen.getByRole('button', { name: 'Set Password' }));
    await waitFor(() => expect(finishModeChange).toHaveBeenCalled());
    expect(createOtherModeDatabase).toHaveBeenCalledTimes(2);
    expect(finishModeChange).toHaveBeenCalledTimes(1);
  });
});
