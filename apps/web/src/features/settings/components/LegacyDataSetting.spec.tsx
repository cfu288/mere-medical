import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import {
  deleteLegacy,
  downloadLegacy,
  getRxDb13DatabaseStatus,
} from '../../../storage/recovery';
import { LegacyDataSetting } from './LegacyDataSetting';

jest.mock('../../../storage/recovery');

describe('LegacyDataSetting', () => {
  beforeEach(() => {
    jest.mocked(deleteLegacy).mockResolvedValue(undefined);
    jest.mocked(downloadLegacy).mockResolvedValue(undefined);
  });

  afterEach(() => jest.resetAllMocks());

  it('if no RxDB 13 database exists, then LegacyDataSetting renders nothing', async () => {
    jest.mocked(getRxDb13DatabaseStatus).mockResolvedValue({
      exists: false,
      unprotected: false,
    });
    const { container } = render(<LegacyDataSetting />);
    await waitFor(() => expect(getRxDb13DatabaseStatus).toHaveBeenCalled());

    expect(container.textContent).toBe('');
  });

  it('when a user confirms deletion with a second click, then the RxDB 13 database is deleted', async () => {
    jest.mocked(getRxDb13DatabaseStatus).mockResolvedValue({
      exists: true,
      unprotected: false,
    });
    render(<LegacyDataSetting />);

    fireEvent.click(
      await screen.findByRole('button', { name: 'Delete old copy' }),
    );
    expect(deleteLegacy).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole('button', { name: 'Delete permanently' }));

    await waitFor(() => expect(deleteLegacy).toHaveBeenCalledTimes(1));
    await waitFor(() =>
      expect(screen.queryByText(/Records from before/)).toBeNull(),
    );
  });

  it.each([undefined, 'plain'] as const)(
    'when rendered, then the automatic deletion notice is shown only if every record was copied (uncopied mode: %s)',
    async (uncopiedMode) => {
      jest.mocked(getRxDb13DatabaseStatus).mockResolvedValue({
        exists: true,
        uncopiedMode,
        unprotected: false,
      });
      render(<LegacyDataSetting />);

      await screen.findByText(/older copy of your records/);
      expect(!!screen.queryByText(/deletes it the next time/)).toBe(
        !uncopiedMode,
      );
    },
  );

  it('if the RxDB 13 database is unprotected, then LegacyDataSetting shows a password warning', async () => {
    jest.mocked(getRxDb13DatabaseStatus).mockResolvedValue({
      exists: true,
      unprotected: true,
    });
    render(<LegacyDataSetting />);

    await screen.findByText(/Your password does not protect this older copy/);
  });

  it.each([
    { mode: 'plain' },
    { mode: 'encrypted', password: 'old password' },
  ] as const)(
    'when a user downloads $mode records from the previous release, then downloadLegacy is called',
    async (credentials) => {
      jest.mocked(getRxDb13DatabaseStatus).mockResolvedValue({
        exists: true,
        uncopiedMode: credentials.mode,
        unprotected: false,
      });
      render(<LegacyDataSetting />);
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
        expect(downloadLegacy).toHaveBeenCalledWith(credentials),
      );
    },
  );

  it('if deleting the RxDB 13 database fails, then LegacyDataSetting shows an error alert', async () => {
    jest.mocked(getRxDb13DatabaseStatus).mockResolvedValue({
      exists: true,
      unprotected: false,
    });
    jest.mocked(deleteLegacy).mockRejectedValue(new Error('blocked'));
    jest.spyOn(console, 'error').mockImplementation(() => undefined);
    render(<LegacyDataSetting />);

    fireEvent.click(
      await screen.findByRole('button', { name: 'Delete old copy' }),
    );
    fireEvent.click(screen.getByRole('button', { name: 'Delete permanently' }));

    expect((await screen.findByRole('alert')).textContent).toMatch(
      /Nothing was changed/,
    );
  });
});
