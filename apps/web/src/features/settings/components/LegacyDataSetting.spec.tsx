import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import {
  copyLegacyAgain,
  deleteLegacy,
  legacyStatus,
} from '../../../app/providers/storage/recovery';
import { LegacyDataSetting } from './LegacyDataSetting';

jest.mock('../../../app/providers/storage/recovery');

describe('LegacyDataSetting', () => {
  beforeEach(() => {
    jest.mocked(deleteLegacy).mockResolvedValue(undefined);
    jest.mocked(copyLegacyAgain).mockResolvedValue(undefined);
  });

  afterEach(() => jest.resetAllMocks());

  it('shows nothing when no old copy exists', async () => {
    jest.mocked(legacyStatus).mockResolvedValue({
      exists: false,
      changed: false,
      expires: true,
      neverCopied: false,
      unprotected: false,
      restoreMode: 'plain',
    });
    const { container } = render(<LegacyDataSetting />);
    await waitFor(() => expect(legacyStatus).toHaveBeenCalled());

    expect(container.textContent).toBe('');
  });

  it('deletes the old copy only after a second, explicit click', async () => {
    jest.mocked(legacyStatus).mockResolvedValue({
      exists: true,
      changed: false,
      expires: true,
      neverCopied: false,
      unprotected: false,
      restoreMode: 'plain',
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

  it.each([true, false])(
    'promises automatic deletion only when it will happen (%s)',
    async (expires) => {
      jest.mocked(legacyStatus).mockResolvedValue({
        exists: true,
        changed: false,
        expires,
        neverCopied: false,
        unprotected: false,
        restoreMode: 'plain',
      });
      render(<LegacyDataSetting />);

      await screen.findByText(/older copy of your records/);
      expect(!!screen.queryByText(/deleted automatically/)).toBe(expires);
    },
  );

  it('warns when the older copy is readable although a password is set', async () => {
    jest.mocked(legacyStatus).mockResolvedValue({
      exists: true,
      changed: false,
      expires: false,
      neverCopied: true,
      unprotected: true,
      restoreMode: undefined,
    });
    render(<LegacyDataSetting />);

    await screen.findByText(/Your password does not protect this older copy/);
  });

  it('says when the previous version changed the old copy, and offers it after a warning', async () => {
    jest.mocked(legacyStatus).mockResolvedValue({
      exists: true,
      changed: true,
      expires: false,
      neverCopied: false,
      unprotected: false,
      restoreMode: 'plain',
    });
    render(<LegacyDataSetting />);

    fireEvent.click(
      await screen.findByRole('button', {
        name: 'Use the records from the older version',
      }),
    );
    expect(copyLegacyAgain).not.toHaveBeenCalled();
    expect(screen.getByRole('alert').textContent).toMatch(
      /replaces the records/,
    );
  });

  it('reports a failed delete and keeps the section', async () => {
    jest.mocked(legacyStatus).mockResolvedValue({
      exists: true,
      changed: false,
      expires: true,
      neverCopied: false,
      unprotected: false,
      restoreMode: 'plain',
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
