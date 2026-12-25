import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import {
  deleteLegacy,
  downloadLegacy,
  legacyStatus,
} from '../../../app/providers/storage/recovery';
import { LegacyDataSetting } from './LegacyDataSetting';

jest.mock('../../../app/providers/storage/recovery');

describe('LegacyDataSetting', () => {
  beforeEach(() => {
    jest.mocked(deleteLegacy).mockResolvedValue(undefined);
    jest.mocked(downloadLegacy).mockResolvedValue(undefined);
  });

  afterEach(() => jest.resetAllMocks());

  it('shows nothing when no old copy exists', async () => {
    jest.mocked(legacyStatus).mockResolvedValue({
      exists: false,
      unprotected: false,
    });
    const { container } = render(<LegacyDataSetting />);
    await waitFor(() => expect(legacyStatus).toHaveBeenCalled());

    expect(container.textContent).toBe('');
  });

  it('deletes the old copy only after a second, explicit click', async () => {
    jest.mocked(legacyStatus).mockResolvedValue({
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
    'promises automatic deletion only when it will happen (records not copied: %s)',
    async (uncopiedMode) => {
      jest.mocked(legacyStatus).mockResolvedValue({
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

  it('warns when the older copy is readable although a password is set', async () => {
    jest.mocked(legacyStatus).mockResolvedValue({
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
    'offers to download records the previous version changed ($mode)',
    async (access) => {
      jest.mocked(legacyStatus).mockResolvedValue({
        exists: true,
        uncopiedMode: access.mode,
        unprotected: false,
      });
      render(<LegacyDataSetting />);
      const button = await screen.findByRole('button', {
        name: 'Download older records',
      });
      if (access.mode === 'encrypted') {
        fireEvent.change(
          screen.getByLabelText('Password from the older version'),
          { target: { value: access.password } },
        );
      }
      fireEvent.click(button);

      await waitFor(() => expect(downloadLegacy).toHaveBeenCalledWith(access));
    },
  );

  it('reports a failed delete and keeps the section', async () => {
    jest.mocked(legacyStatus).mockResolvedValue({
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
