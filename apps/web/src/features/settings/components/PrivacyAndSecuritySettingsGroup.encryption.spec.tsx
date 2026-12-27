import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { useRxDb } from '../../../app/providers/RxDbProvider';
import { copyInto } from '../../../storage/copyInto';
import {
  closeDatabase,
  damagedRecordCount,
  deleteOpenDatabase,
  flushDatabase,
  isEncrypted,
  syncDatabase,
} from '../../../storage/database';
import {
  switchToDatabase,
  createOtherModeDatabase,
  finishSwitch,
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
    jest.mocked(finishSwitch).mockImplementation(async () => {
      events.push('finish');
    });
    jest
      .mocked(deleteOpenDatabase)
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

  it('removes the unencrypted source only after encrypted data and mode are saved (#449.3)', async () => {
    await toggle(false);
    await waitFor(() => expect(finishSwitch).toHaveBeenCalled());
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

  it('removes the encrypted source last after a successful decryption', async () => {
    await toggle(true);
    await waitFor(() => expect(finishSwitch).toHaveBeenCalled());
    expect(createOtherModeDatabase).toHaveBeenCalledWith({ mode: 'plain' });
    await waitFor(() =>
      expect(events.slice(-3)).toEqual(['flush', 'commit-target', 'finish']),
    );
    expect(source.remove).not.toHaveBeenCalled();
  });

  it.each([
    ['creating the target', createOtherModeDatabase, 0],
    ['copying the records', copyInto, 1],
    ['flushing the target', flushDatabase, 1],
    ['switching to the target', switchToDatabase, 1],
  ])(
    'if %s fails when encryption is turned on, then the source is kept and an alert is shown (#449.2)',
    async (_step, step, removedTargets) => {
      jest.mocked(step as jest.Mock).mockRejectedValueOnce(new Error());

      await toggle(false);

      expect((await screen.findByRole('alert')).textContent).toMatch(
        /Couldn.t turn on password protection/,
      );
      expect(finishSwitch).not.toHaveBeenCalled();
      expect(source.remove).not.toHaveBeenCalled();
      expect(target.remove).toHaveBeenCalledTimes(removedTargets);
    },
  );

  it('keeps the encrypted source when saving the unencrypted mode fails (#449.1)', async () => {
    jest.mocked(switchToDatabase).mockRejectedValueOnce(new Error());

    await toggle(true);

    expect((await screen.findByRole('alert')).textContent).toMatch(
      /Couldn.t remove password protection/,
    );
    expect(finishSwitch).not.toHaveBeenCalled();
    expect(source.remove).not.toHaveBeenCalled();
    expect(target.remove).toHaveBeenCalledTimes(1);
  });

  it('if SwitchUndoneError is thrown during cleanup, then an alert is shown and the target is kept', async () => {
    const lost = Object.assign(new Error(), { name: 'SwitchUndoneError' });
    jest.mocked(finishSwitch).mockRejectedValueOnce(lost);
    await toggle(false);
    await waitFor(() => expect(screen.getByRole('alert')).toBeTruthy());
    expect(screen.getByRole('alert').textContent).toMatch(
      /Couldn.t turn on password protection/,
    );
    expect(target.remove).not.toHaveBeenCalled();
  });

  it('if cleanup fails after enabling encryption, then an alert warns about the unprotected copy', async () => {
    jest.mocked(finishSwitch).mockRejectedValueOnce(new Error());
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
    jest
      .mocked(getRxDb13DatabaseStatus)
      .mockResolvedValueOnce({ unprotected: false })
      .mockResolvedValue({ unprotected: true });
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
    expect(finishSwitch).not.toHaveBeenCalled();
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

  it('keeps the committed target selected if source cleanup fails', async () => {
    jest.mocked(finishSwitch).mockRejectedValueOnce(new Error());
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
    expect(finishSwitch).not.toHaveBeenCalled();
    expect(source.remove).not.toHaveBeenCalled();
    expect(screen.getByRole('alert').textContent).toMatch(
      /Reload Mere before you try again/,
    );
    expect(screen.getByRole('button', { name: 'Reload Mere' })).toBeTruthy();
  });

  it('allows a retry after discarding a failed migration', async () => {
    jest.mocked(copyInto).mockRejectedValueOnce(new Error());
    await toggle(false);
    await waitFor(() => expect(screen.getByRole('alert')).toBeTruthy());
    fireEvent.click(screen.getByRole('button', { name: 'Set Password' }));
    await waitFor(() => expect(finishSwitch).toHaveBeenCalled());
    expect(createOtherModeDatabase).toHaveBeenCalledTimes(2);
    expect(finishSwitch).toHaveBeenCalledTimes(1);
  });
});
