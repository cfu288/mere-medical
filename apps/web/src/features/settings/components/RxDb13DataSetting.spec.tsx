import {
  fireEvent,
  render,
  screen,
  waitFor,
  within,
} from '@testing-library/react';
import {
  deleteRxDb13Records,
  downloadRxDb13Records,
  getRxDb13Copies,
} from '../../../storage/recovery';
import { RxDb13PasswordError } from '../../../storage/rxDb13/reader';
import { RxDb13DataSetting } from './RxDb13DataSetting';

jest.mock('../../../storage/recovery');

describe('RxDb13DataSetting', () => {
  beforeEach(() => {
    jest.mocked(deleteRxDb13Records).mockResolvedValue(undefined);
    jest.mocked(downloadRxDb13Records).mockResolvedValue(undefined);
  });

  afterEach(() => jest.resetAllMocks());

  it('if no RxDB 13 database exists, then nothing is shown', async () => {
    jest.mocked(getRxDb13Copies).mockResolvedValue([]);
    const { container } = render(<RxDb13DataSetting />);
    await waitFor(() => expect(getRxDb13Copies).toHaveBeenCalled());

    expect(container.textContent).toBe('');
  });

  it('when a user confirms deletion in the dialog, then deletion of the RxDB 13 records is requested', async () => {
    jest
      .mocked(getRxDb13Copies)
      .mockResolvedValueOnce([
        {
          mode: 'plain',
          isCopied: true,
          isUnprotected: false,
        },
      ])
      .mockResolvedValue([]);
    render(<RxDb13DataSetting />);

    fireEvent.click(
      await screen.findByRole('button', { name: 'Delete old copy' }),
    );
    expect(deleteRxDb13Records).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole('button', { name: 'Delete permanently' }));

    await waitFor(() => expect(deleteRxDb13Records).toHaveBeenCalledTimes(1));
    await waitFor(() =>
      expect(screen.queryByText(/Records from before/)).toBeNull(),
    );
  });

  it('if every record was copied, then the automatic deletion notice is shown', async () => {
    jest
      .mocked(getRxDb13Copies)
      .mockResolvedValue([
        { mode: 'plain', isCopied: true, isUnprotected: false },
      ]);
    render(<RxDb13DataSetting />);

    await screen.findByText(/tries to remove them on its own/);
  });

  it('if some records were not copied, then the automatic deletion notice is not shown', async () => {
    jest.mocked(getRxDb13Copies).mockResolvedValue([
      {
        mode: 'plain',
        isCopied: false,
        isUnprotected: false,
      },
    ]);
    render(<RxDb13DataSetting />);

    await screen.findByText(/may hold records or changes you do not see here/);
    expect(screen.queryByText(/tries to remove them on its own/)).toBeNull();
    screen.getByRole('button', { name: 'Delete older records' });
  });

  it('if the RxDB 13 database has no password while encryption is on, then a password warning is shown', async () => {
    jest.mocked(getRxDb13Copies).mockResolvedValue([
      {
        mode: 'plain',
        isCopied: true,
        isUnprotected: true,
      },
    ]);
    render(<RxDb13DataSetting />);

    await screen.findByText(
      /Your password does not protect these older records/,
    );
  });

  it.each([
    { mode: 'plain' },
    { mode: 'encrypted', password: 'old password' },
  ] as const)(
    'when a user downloads $mode records from the previous release, then a download is requested with that mode',
    async (credentials) => {
      jest.mocked(getRxDb13Copies).mockResolvedValue([
        {
          mode: credentials.mode,
          isCopied: false,
          isUnprotected: false,
        },
      ]);
      render(<RxDb13DataSetting />);
      const button = await screen.findByRole('button', {
        name: 'Download older records',
      });
      if (credentials.mode === 'encrypted') {
        fireEvent.change(
          screen.getByLabelText('Password from the older version'),
          { target: { value: credentials.password } },
        );
      }
      fireEvent.click(button);

      await waitFor(() =>
        expect(downloadRxDb13Records).toHaveBeenCalledWith(credentials),
      );
    },
  );

  it('if deleting the RxDB 13 database fails, then an error alert is shown', async () => {
    jest.mocked(getRxDb13Copies).mockResolvedValue([
      {
        mode: 'plain',
        isCopied: true,
        isUnprotected: false,
      },
    ]);
    jest.mocked(deleteRxDb13Records).mockRejectedValue(new Error('blocked'));
    jest.spyOn(console, 'error').mockImplementation(() => undefined);
    render(<RxDb13DataSetting />);

    fireEvent.click(
      await screen.findByRole('button', { name: 'Delete old copy' }),
    );
    fireEvent.click(screen.getByRole('button', { name: 'Delete permanently' }));

    expect((await screen.findByRole('alert')).textContent).toMatch(
      /That did not work/,
    );
  });

  it('when a user downloads older records with a wrong password, then a wrong password message is shown', async () => {
    jest.mocked(getRxDb13Copies).mockResolvedValue([
      {
        mode: 'encrypted',
        isCopied: false,
        isUnprotected: false,
      },
    ]);
    jest
      .mocked(downloadRxDb13Records)
      .mockRejectedValue(new RxDb13PasswordError());
    jest.spyOn(console, 'error').mockImplementation(() => undefined);
    render(<RxDb13DataSetting />);

    fireEvent.click(
      await screen.findByRole('button', { name: 'Download older records' }),
    );

    await screen.findByText('That password is not correct.');
  });

  it('when a user clicks the delete button twice without confirming in the dialog, then the older records are not deleted', async () => {
    jest.mocked(getRxDb13Copies).mockResolvedValue([
      {
        mode: 'plain',
        isCopied: false,
        isUnprotected: false,
      },
    ]);
    render(<RxDb13DataSetting />);
    const deleteButton = await screen.findByRole('button', {
      name: 'Delete older records',
    });

    fireEvent.click(deleteButton);
    fireEvent.click(deleteButton);

    expect(deleteRxDb13Records).not.toHaveBeenCalled();
  });

  it('when a user deletes the protected RxDB 13 copy while both copies exist, then the unprotected copy and its warning remain', async () => {
    jest
      .mocked(getRxDb13Copies)
      .mockResolvedValueOnce([
        { mode: 'encrypted', isCopied: false, isUnprotected: false },
        { mode: 'plain', isCopied: false, isUnprotected: true },
      ])
      .mockResolvedValue([
        { mode: 'plain', isCopied: false, isUnprotected: true },
      ]);
    render(<RxDb13DataSetting />);
    const [protectedCopy, unprotectedCopy] =
      await screen.findAllByRole('listitem');
    expect(protectedCopy.textContent).not.toMatch(/does not protect/);
    expect(unprotectedCopy.textContent).toMatch(/does not protect/);

    fireEvent.click(
      within(protectedCopy).getByRole('button', {
        name: 'Delete older records',
      }),
    );
    fireEvent.click(screen.getByRole('button', { name: 'Delete permanently' }));

    await waitFor(() =>
      expect(screen.getAllByRole('listitem')).toHaveLength(1),
    );
    expect(deleteRxDb13Records).toHaveBeenCalledTimes(1);
    expect(deleteRxDb13Records).toHaveBeenCalledWith('encrypted');
    screen.getByText(/does not protect/);
  });

  it('if an unprotected RxDB 13 copy remains from before a password was set, then both the password warning and the uncompared-copy notice are shown', async () => {
    jest
      .mocked(getRxDb13Copies)
      .mockResolvedValue([
        { mode: 'plain', isCopied: false, isUnprotected: true },
      ]);
    render(<RxDb13DataSetting />);

    await screen.findByText(/does not protect/);
    screen.getByText(/may hold records found nowhere else/);
  });
});
