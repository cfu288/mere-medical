// Mere keeps a user's RxDB 13 databases until it is safe to delete them. This
// Settings row lets the user download records that were not copied, or delete
// the old databases, which take up space and may not be protected by the
// password.

import { useEffect, useState } from 'react';
import { useRunWithErrorMessage } from '../../../shared/hooks/useRunWithErrorMessage';
import {
  deleteRxDb13Databases,
  downloadRxDb13Records,
  getRxDb13DatabaseStatus,
  type RxDb13DatabaseStatus,
} from '../../../storage/recovery';
import type { DatabaseCredentials } from '../../../storage/storageState';

const deleteButtonClass =
  'disabled:opacity-50 relative ml-4 inline-flex flex-shrink-0 cursor-pointer items-center rounded-md border border-transparent px-4 py-2 text-sm font-bold text-white shadow-sm focus:outline-none focus:ring-2 focus:ring-offset-2';

export function RxDb13DataSetting() {
  const [status, setStatus] = useState<RxDb13DatabaseStatus>();
  const [isConfirmingDelete, setIsConfirmingDelete] = useState(false);
  const [password, setPassword] = useState('');
  const { run, busy, errorMessage } = useRunWithErrorMessage(
    'That did not work. Please try again.',
  );

  useEffect(() => {
    getRxDb13DatabaseStatus().then(setStatus, console.error);
  }, []);

  if (!status) {
    return null;
  }

  const credentials: DatabaseCredentials =
    status.uncopiedMode === 'encrypted'
      ? { mode: 'encrypted', password }
      : { mode: 'plain' };

  const deleteOldCopy = async () => {
    await run(async () => {
      await deleteRxDb13Databases();
      setStatus(undefined);
    });
    setIsConfirmingDelete(false);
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
              onClick={() => run(() => downloadRxDb13Records(credentials))}
            >
              Download older records
            </button>
            <p>The downloaded file is not protected with a password.</p>
          </div>
        )}
        {errorMessage && (
          <p
            role="alert"
            className="pt-2 text-sm text-red-500 dark:text-red-400"
          >
            {errorMessage}
          </p>
        )}
      </div>
      {isConfirmingDelete ? (
        <button
          type="button"
          disabled={busy}
          className={`${deleteButtonClass} bg-red-600 hover:bg-red-700 focus:ring-red-500`}
          onClick={deleteOldCopy}
        >
          Delete permanently
        </button>
      ) : (
        <button
          type="button"
          disabled={busy}
          className={`${deleteButtonClass} bg-primary-600 hover:bg-primary-700 focus:ring-primary-500`}
          onClick={() => setIsConfirmingDelete(true)}
        >
          Delete old copy
        </button>
      )}
    </li>
  );
}
