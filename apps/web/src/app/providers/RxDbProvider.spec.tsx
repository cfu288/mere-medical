import { act, fireEvent, render, screen } from '@testing-library/react';

import {
  LocalConfigProvider,
  useUpdateLocalConfig,
} from './LocalConfigProvider';
import { NotificationProvider } from './NotificationProvider';
import { RxDbProvider } from './RxDbProvider';
import { damagedRecords } from '../../storage/database';
import { type OpeningStep } from '../../storage/legacy/copyLegacy';
import { openAppDatabase, selectedMode } from '../../storage/openDatabase';
import { legacyStatus } from '../../storage/recovery';
import { holdShared } from '../../storage/tabLock';

jest.mock('../../storage/openDatabase', () => ({
  openAppDatabase: jest.fn(),
  selectedMode: jest.fn(),
}));
jest.mock('../../storage/database', () => ({
  openDemoDatabase: jest.fn(),
  damagedRecords: jest.fn(() => 0),
}));
jest.mock('../../storage/tabLock', () => ({
  holdShared: jest.fn().mockResolvedValue(undefined),
  listenForReload: jest.fn(),
  withExclusive: jest.fn((fn: () => unknown) => fn()),
}));
jest.mock('../../storage/recovery', () => ({ legacyStatus: jest.fn() }));
jest.mock('../../storage/oldTabs', () => ({ watchOldTabs: jest.fn() }));

const database = {} as Awaited<ReturnType<typeof openAppDatabase>>;

function renderApp(children: React.ReactNode = <p>the app</p>) {
  return render(
    <NotificationProvider>
      <LocalConfigProvider>
        <RxDbProvider>{children}</RxDbProvider>
      </LocalConfigProvider>
    </NotificationProvider>,
  );
}

function useEncryptedMode() {
  localStorage.setItem(
    'config',
    JSON.stringify({ use_encrypted_database: true }),
  );
  jest.mocked(selectedMode).mockResolvedValue('encrypted');
}

describe('RxDbProvider', () => {
  beforeEach(() => {
    Object.defineProperty(globalThis, 'IS_DEMO', {
      configurable: true,
      value: 'disabled',
    });
    Object.defineProperty(globalThis, 'MERE_APP_VERSION', {
      configurable: true,
      value: 'test',
    });
    jest.spyOn(console, 'error').mockImplementation(() => undefined);
    jest.mocked(selectedMode).mockResolvedValue('plain');
    jest.mocked(legacyStatus).mockResolvedValue({
      exists: false,
      unprotected: false,
    });
  });

  it.each([
    ['unprotected', /not protected by your password/],
    ['uncopiedMode', /saved records on this device that are not shown/],
  ])(
    'if the RxDB 13 database is %s, then a warning is shown',
    async (what, text) => {
      jest.mocked(openAppDatabase).mockResolvedValue(database);
      jest.mocked(legacyStatus).mockResolvedValue({
        exists: true,
        unprotected: false,
        [what]: what === 'uncopiedMode' ? 'plain' : true,
      });

      renderApp();

      await screen.findByText(text);
    },
  );

  it('if records are damaged and an unprotected RxDB 13 database exists, then both warnings are shown', async () => {
    useEncryptedMode();
    jest.mocked(damagedRecords).mockReturnValueOnce(2);
    jest.mocked(openAppDatabase).mockResolvedValue(database);
    jest.mocked(legacyStatus).mockResolvedValue({
      exists: true,
      unprotected: true,
    });
    renderApp();
    fireEvent.change(await screen.findByPlaceholderText('Password'), {
      target: { value: 'pw' },
    });
    fireEvent.click(screen.getByRole('button', { name: 'Unlock' }));

    await screen.findByText(
      /2 records could not be read.*not protected by your password/,
    );
  });

  afterEach(() => {
    Reflect.deleteProperty(globalThis, 'IS_DEMO');
    Reflect.deleteProperty(globalThis, 'MERE_APP_VERSION');
    jest.restoreAllMocks();
    jest.mocked(openAppDatabase).mockReset();
    localStorage.clear();
  });

  it('shows an error with a reload button when the database cannot be opened', async () => {
    jest
      .mocked(openAppDatabase)
      .mockRejectedValue(new Error('storage unavailable'));
    renderApp();

    expect((await screen.findByRole('alert')).textContent).toContain(
      'There was an error initializing the database. Please try again.',
    );
    screen.getByRole('button', { name: 'Reload' });
    expect(screen.queryByText('the app')).toBeNull();
  });

  it('ignores a second unlock while the database is opening', async () => {
    useEncryptedMode();
    jest.mocked(openAppDatabase).mockReturnValue(new Promise(() => undefined));
    renderApp();
    fireEvent.change(await screen.findByPlaceholderText('Password'), {
      target: { value: 'secret' },
    });

    fireEvent.click(screen.getByRole('button', { name: 'Unlock' }));
    fireEvent.click(screen.getByRole('button', { name: 'Unlock' }));
    await act(async () => undefined);

    expect(openAppDatabase).toHaveBeenCalledTimes(1);
  });

  it('when a user unlocks in encrypted mode, then the database opens only after this tab holds the app lock', async () => {
    useEncryptedMode();
    let grant: () => void = () => undefined;
    jest
      .mocked(holdShared)
      .mockReturnValueOnce(new Promise<void>((resolve) => (grant = resolve)));
    jest.mocked(openAppDatabase).mockReturnValue(new Promise(() => undefined));
    renderApp();
    fireEvent.change(await screen.findByPlaceholderText('Password'), {
      target: { value: 'secret' },
    });

    fireEvent.click(screen.getByRole('button', { name: 'Unlock' }));
    await act(async () => undefined);
    expect(openAppDatabase).not.toHaveBeenCalled();

    await act(async () => grant());
    expect(openAppDatabase).toHaveBeenCalledTimes(1);
  });

  it('when a user enters the wrong password, then an incorrect password message is shown', async () => {
    useEncryptedMode();
    jest.mocked(openAppDatabase).mockRejectedValue(
      Object.assign(new Error('wrong password'), {
        name: 'WrongPasswordError',
      }),
    );
    renderApp();
    fireEvent.change(await screen.findByPlaceholderText('Password'), {
      target: { value: 'secret' },
    });

    fireEvent.click(screen.getByRole('button', { name: 'Unlock' }));

    await screen.findByText('That password is not correct.');
  });

  it('if the RxDB 13 value disagrees with encrypted mode, then the password prompt is shown without changing it', async () => {
    localStorage.setItem(
      'config',
      JSON.stringify({ use_encrypted_database: false }),
    );
    jest.mocked(selectedMode).mockResolvedValue('encrypted');
    renderApp();

    await screen.findByPlaceholderText('Password');
    expect(openAppDatabase).not.toHaveBeenCalled();
    expect(localStorage.getItem('config')).toBe(
      JSON.stringify({ use_encrypted_database: false }),
    );
  });

  it('if other tabs still run the previous release, then a prompt asks to close them until opening starts', async () => {
    let progress: (step: OpeningStep) => void = () => undefined;
    jest.mocked(openAppDatabase).mockImplementation((_access, onProgress) => {
      progress = onProgress ?? progress;
      return new Promise(() => undefined);
    });
    renderApp();
    await act(async () => undefined);

    act(() => progress({ name: 'waiting-for-tabs', tabs: 2 }));
    expect(screen.getByRole('status').textContent).toContain(
      'Close the other Mere tabs (2)',
    );

    act(() => progress({ name: 'starting' }));
    expect(screen.queryByRole('status')).toBeNull();
  });

  it('if updating the database fails, then retry and record download options are shown', async () => {
    jest
      .mocked(openAppDatabase)
      .mockRejectedValue(
        Object.assign(new Error('failed'), { name: 'UpdateFailedError' }),
      );
    renderApp();

    await screen.findByText('The update could not finish on this device');
    screen.getByRole('button', { name: 'Try again' });
    screen.getByRole('button', { name: 'Download my records' });
  });

  it('when a user edits the password after an update failure, then the recovery button stays visible', async () => {
    useEncryptedMode();
    jest
      .mocked(openAppDatabase)
      .mockRejectedValue(
        Object.assign(new Error('failed'), { name: 'UpdateFailedError' }),
      );
    renderApp();
    const password = await screen.findByPlaceholderText('Password');
    fireEvent.change(password, { target: { value: 'wrogn' } });
    fireEvent.click(screen.getByRole('button', { name: 'Unlock' }));
    await screen.findByRole('button', { name: 'Download my records' });

    fireEvent.change(password, { target: { value: 'wrong' } });

    screen.getByRole('button', { name: 'Download my records' });
  });

  it('if the saved storage state is unrecognized, then an alert is shown and the database does not open', async () => {
    jest.mocked(selectedMode).mockRejectedValue(
      Object.assign(new Error('unknown'), {
        name: 'UnknownStorageStateError',
      }),
    );
    renderApp();

    expect((await screen.findByRole('alert')).textContent).toContain(
      'does not recognize how your records are stored',
    );
    expect(openAppDatabase).not.toHaveBeenCalled();
  });

  it('if the page is in an insecure context, then a secure-address alert is shown without opening the database', async () => {
    Object.defineProperty(window, 'isSecureContext', {
      configurable: true,
      value: false,
    });
    renderApp();

    expect((await screen.findByRole('alert')).textContent).toContain(
      'Mere needs a secure address',
    );
    expect(openAppDatabase).not.toHaveBeenCalled();
    Reflect.deleteProperty(window, 'isSecureContext');
  });

  it('keeps the open database mounted when the encryption setting changes', async () => {
    function App() {
      const update = useUpdateLocalConfig();
      return (
        <>
          <button onClick={() => update({ use_encrypted_database: true })}>
            encrypt
          </button>
          <button onClick={() => update({ use_encrypted_database: false })}>
            decrypt
          </button>
        </>
      );
    }
    jest.mocked(openAppDatabase).mockResolvedValueOnce(database);
    renderApp(<App />);
    const encrypt = await screen.findByRole('button', { name: 'encrypt' });

    fireEvent.click(encrypt);
    expect(screen.getByRole('button', { name: 'encrypt' })).toBe(encrypt);

    jest
      .mocked(openAppDatabase)
      .mockRejectedValueOnce(new Error('storage unavailable'));
    fireEvent.click(screen.getByRole('button', { name: 'decrypt' }));
    await act(async () => undefined);

    expect(screen.getByRole('button', { name: 'encrypt' })).toBe(encrypt);
    expect(screen.queryByRole('alert')).toBeNull();
  });
});
