// This component renders a Settings row when RxDB 13 databases remain on the
// device. Users can download uncopied records or delete the old databases.

import { useEffect, useState } from 'react';
import {
  deleteRxDb13Databases,
  downloadRxDb13Records,
  getRxDb13DatabaseStatus,
  type RxDb13DatabaseStatus,
} from '../../../storage/recovery';

const deleteButtonClass =
  'disabled:opacity-50 relative ml-4 inline-flex flex-shrink-0 cursor-pointer items-center rounded-md border border-transparent px-4 py-2 text-sm font-bold text-white shadow-sm focus:outline-none focus:ring-2 focus:ring-offset-2';

export function RxDb13DataSetting() {
  const [status, setStatus] = useState<RxDb13DatabaseStatus>({
    exists: false,
    unprotected: false,
  });
  const [isConfirmingDelete, setConfirming] = useState(false);
  const [busy, setBusy] = useState(false);
  const [password, setPassword] = useState('');
  const [error, setError] = useState('');

  useEffect(() => {
    getRxDb13DatabaseStatus().then(setStatus, () => undefined);
  }, []);

  if (!status.exists) return null;

  const runAndShowErrors = (action: () => Promise<void>) => async () => {
    setError('');
    setBusy(true);
    try {
      await action();
    } catch (e) {
      console.error(e);
      setError(
        (e as Error)?.name === 'RxDb13PasswordError'
          ? 'That password is not correct.'
          : 'That did not work. Nothing was changed.',
      );
    }
    setBusy(false);
    setConfirming(false);
  };

  return (
    <li className="flex items-center py-4">
      <div className="flex flex-1 flex-col">
        <h2 className="text-primary-800 dark:text-primary-200 text-lg leading-6">
          Records from before the update
        </h2>
        <p className="pt-2 text-sm text-gray-800 dark:text-gray-200">
          An update to Mere left an older copy of your records on this device.{' '}
          {status.uncopiedMode
            ? 'You can delete it to free up space.'
            : 'Mere deletes it the next time it opens, or you can delete it now.'}{' '}
          Only an older version of Mere needs it.
        </p>
        {status.unprotected && (
          <p
            role="status"
            className="pt-2 text-sm text-red-500 dark:text-red-400"
          >
            Your password does not protect this older copy. Anyone who can read
            the files on this device can read it until it is deleted.
          </p>
        )}
        {status.uncopiedMode && (
          <div className="pt-2 text-sm text-gray-800 dark:text-gray-200">
            <p role="status">
              This copy holds records from an older version of Mere that are not
              in the records you see now. To use them, download them and import
              the file as a backup. Importing replaces the records you see now.
            </p>
            {status.uncopiedMode === 'encrypted' && (
              <input
                type="password"
                autoComplete="off"
                aria-label="Password from the older version"
                placeholder="Password from the older version"
                className="mt-2 block w-full rounded-md border border-gray-300 bg-white p-2 dark:border-gray-600 dark:bg-gray-900"
                value={password}
                onChange={(e) => setPassword(e.target.value)}
              />
            )}
            <button
              type="button"
              disabled={busy}
              className="mt-2 underline disabled:opacity-50"
              onClick={runAndShowErrors(() =>
                downloadRxDb13Records(
                  status.uncopiedMode === 'encrypted'
                    ? { mode: 'encrypted', password }
                    : { mode: 'plain' },
                ),
              )}
            >
              Download older records
            </button>
            <p>The downloaded file is not protected with a password.</p>
          </div>
        )}
        {error && (
          <p
            role="alert"
            className="pt-2 text-sm text-red-500 dark:text-red-400"
          >
            {error}
          </p>
        )}
      </div>
      {isConfirmingDelete ? (
        <button
          type="button"
          disabled={busy}
          className={`${deleteButtonClass} bg-red-600 hover:bg-red-700 focus:ring-red-500`}
          onClick={runAndShowErrors(async () => {
            await deleteRxDb13Databases();
            setStatus((current) => ({ ...current, exists: false }));
          })}
        >
          Delete permanently
        </button>
      ) : (
        <button
          type="button"
          disabled={busy}
          className={`${deleteButtonClass} bg-primary-600 hover:bg-primary-700 focus:ring-primary-500`}
          onClick={() => setConfirming(true)}
        >
          Delete old copy
        </button>
      )}
    </li>
  );
}
