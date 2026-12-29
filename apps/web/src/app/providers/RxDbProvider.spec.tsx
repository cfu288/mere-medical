import {
  act,
  fireEvent,
  render,
  screen,
  waitFor,
} from '@testing-library/react';

import {
  LocalConfigProvider,
  useUpdateLocalConfig,
} from './LocalConfigProvider';
import { NotificationProvider } from './NotificationProvider';
import { RxDbProvider } from './RxDbProvider';
import { damagedRecordCount } from '../../storage/database';
import {
  UpdateFailedError,
  type OpeningStep,
} from '../../storage/rxDb13/copyRxDb13Records';
import { RxDb13PasswordError } from '../../storage/rxDb13/reader';
import {
  openAppDatabase,
  readEncryptionMode,
} from '../../storage/openDatabase';
import {
  downloadRxDb13Records,
  getRxDb13DatabaseStatus,
  hasUnprotectedCopy,
  startEmpty,
} from '../../storage/recovery';
import { WrongPasswordError } from '../../storage/rowStore';
import { UnknownStorageStateError } from '../../storage/storageState';
import { acquireSharedTabLock } from '../../storage/tabLock';

jest.mock('../../storage/openDatabase', () => ({
  ...jest.requireActual('../../storage/openDatabase'),
  openAppDatabase: jest.fn(),
  readEncryptionMode: jest.fn(),
}));
jest.mock('../../storage/database', () => ({
  ...jest.requireActual('../../storage/database'),
  openDemoDatabase: jest.fn(),
  damagedRecordCount: jest.fn(() => 0),
}));
jest.mock('../../storage/tabLock', () => ({
  ...jest.requireActual('../../storage/tabLock'),
  acquireSharedTabLock: jest.fn().mockResolvedValue(undefined),
  listenForReload: jest.fn(),
  withExclusiveTabLock: jest.fn((fn: () => unknown) => fn()),
}));
jest.mock('../../storage/recovery', () => ({
  ...jest.requireActual('../../storage/recovery'),
  getRxDb13DatabaseStatus: jest.fn(),
  downloadRxDb13Records: jest.fn(),
  hasUnprotectedCopy: jest.fn(async () => false),
  startEmpty: jest.fn(),
}));
jest.mock('../../storage/oldTabs', () => ({
  ...jest.requireActual('../../storage/oldTabs'),
  announceCurrentTab: jest.fn(),
}));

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
  jest.mocked(readEncryptionMode).mockResolvedValue('encrypted');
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
    jest.mocked(readEncryptionMode).mockResolvedValue('plain');
    jest.mocked(getRxDb13DatabaseStatus).mockResolvedValue(undefined);
  });

  it('if the RxDB 13 database is not protected by the password, then a warning is shown', async () => {
    jest.mocked(openAppDatabase).mockResolvedValue(database);
    jest
      .mocked(getRxDb13DatabaseStatus)
      .mockResolvedValue({ mode: 'plain', isCopied: true, unprotected: true });

    renderApp();

    await screen.findByText(/not protected by your password/);
  });

  it('if the RxDB 13 database has records that were not copied, then a warning is shown', async () => {
    jest.mocked(openAppDatabase).mockResolvedValue(database);
    jest.mocked(getRxDb13DatabaseStatus).mockResolvedValue({
      mode: 'plain',
      isCopied: false,
      unprotected: false,
    });

    renderApp();

    await screen.findByText(/saved records on this device that are not shown/);
  });

  it('if an unprotected copy of the records remains, then a warning is shown', async () => {
    jest.mocked(openAppDatabase).mockResolvedValue(database);
    jest.mocked(hasUnprotectedCopy).mockResolvedValueOnce(true);

    renderApp();

    await screen.findByText(
      /could not delete the old copy of your records that has no password/,
    );
  });

  it('if records are damaged and an unprotected RxDB 13 database exists, then both warnings are shown', async () => {
    useEncryptedMode();
    jest.mocked(damagedRecordCount).mockReturnValueOnce(2);
    jest.mocked(openAppDatabase).mockResolvedValue(database);
    jest.mocked(getRxDb13DatabaseStatus).mockResolvedValue({
      mode: 'plain',
      isCopied: true,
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
      'Mere could not open your records. Please try again.',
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

  it('if encrypted mode is on, then the password screen appears only after this tab has the shared tab lock', async () => {
    useEncryptedMode();
    let grant: () => void = () => undefined;
    jest
      .mocked(acquireSharedTabLock)
      .mockReturnValueOnce(new Promise<void>((resolve) => (grant = resolve)));
    renderApp();
    await act(async () => undefined);
    expect(screen.queryByPlaceholderText('Password')).toBeNull();

    await act(async () => grant());
    await screen.findByPlaceholderText('Password');
  });

  it('when a user enters the wrong password, then an incorrect password message is shown', async () => {
    useEncryptedMode();
    jest.mocked(openAppDatabase).mockRejectedValue(new WrongPasswordError());
    renderApp();
    fireEvent.change(await screen.findByPlaceholderText('Password'), {
      target: { value: 'secret' },
    });

    fireEvent.click(screen.getByRole('button', { name: 'Unlock' }));

    await screen.findByText('That password is not correct.');
  });

  it('if the RxDB 13 setting says plain but the storage state says encrypted, then the password screen is shown and the setting is kept', async () => {
    localStorage.setItem(
      'config',
      JSON.stringify({ use_encrypted_database: false }),
    );
    jest.mocked(readEncryptionMode).mockResolvedValue('encrypted');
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
    jest.mocked(openAppDatabase).mockRejectedValue(new UpdateFailedError());
    renderApp();

    await screen.findByText('Your records could not move after the update');
    screen.getByRole('button', { name: 'Try again' });
    screen.getByRole('button', { name: 'Save records to a file' });
  });

  it('when a user corrects the password after an update failure, then the download uses the new password', async () => {
    useEncryptedMode();
    jest.mocked(openAppDatabase).mockRejectedValue(new UpdateFailedError());
    renderApp();
    fireEvent.change(await screen.findByPlaceholderText('Password'), {
      target: { value: 'wrogn' },
    });
    fireEvent.click(screen.getByRole('button', { name: 'Unlock' }));

    const saveButton = await screen.findByRole('button', {
      name: 'Save records to a file',
    });
    expect(screen.queryByLabelText('Password for your records')).toBeNull();
    jest
      .mocked(downloadRxDb13Records)
      .mockRejectedValueOnce(new RxDb13PasswordError());
    fireEvent.click(saveButton);

    fireEvent.change(
      await screen.findByLabelText('Password for your records'),
      {
        target: { value: 'corrected' },
      },
    );
    screen.getByText('That password is not correct.');
    fireEvent.click(
      screen.getByRole('button', { name: 'Save records to a file' }),
    );

    await waitFor(() =>
      expect(downloadRxDb13Records).toHaveBeenCalledWith({
        mode: 'encrypted',
        password: 'corrected',
      }),
    );
    expect(screen.queryByRole('button', { name: 'Unlock' })).toBeNull();
  });

  it('when a user chooses to open Mere empty after a failed update, then confirmation is asked first, going back changes nothing, and confirming opens Mere empty', async () => {
    jest.mocked(openAppDatabase).mockRejectedValue(new UpdateFailedError());
    renderApp();

    fireEvent.click(
      await screen.findByRole('button', {
        name: 'Open Mere with no records',
      }),
    );
    screen.getByText(/Your earlier records are not deleted/);
    expect(startEmpty).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole('button', { name: 'Go back' }));
    screen.getByRole('button', { name: 'Try again' });

    fireEvent.click(
      screen.getByRole('button', {
        name: 'Open Mere with no records',
      }),
    );
    fireEvent.click(
      screen.getByRole('button', {
        name: 'Open with no records',
      }),
    );
    await waitFor(() => expect(startEmpty).toHaveBeenCalledWith('plain'));
  });

  it('if the saved storage state is unrecognized, then an alert is shown and the database does not open', async () => {
    jest
      .mocked(readEncryptionMode)
      .mockRejectedValue(new UnknownStorageStateError());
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
