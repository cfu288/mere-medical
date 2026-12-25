import { useEffect, useState } from 'react';
import {
  copyLegacyAgain,
  deleteLegacy,
  legacyStatus,
  type LegacyStatus,
} from '../../../app/providers/storage/recovery';

const button =
  'relative ml-4 inline-flex flex-shrink-0 cursor-pointer items-center rounded-md border border-transparent px-4 py-2 text-sm font-bold text-white shadow-sm focus:outline-none focus:ring-2 focus:ring-offset-2';

export function LegacyDataSetting() {
  const [status, setStatus] = useState<LegacyStatus>({
    exists: false,
    changed: false,
    expires: false,
    neverCopied: false,
    unprotected: false,
  });
  const [confirming, setConfirming] = useState<
    'delete' | 'restore' | undefined
  >();
  const [error, setError] = useState('');

  useEffect(() => {
    legacyStatus().then(setStatus, () => undefined);
  }, []);

  if (!status.exists) return null;

  const run = (action: () => Promise<void>, reload: boolean) => async () => {
    setError('');
    try {
      await action();
      if (reload) window.location.reload();
      else setStatus((current) => ({ ...current, exists: false }));
    } catch (e) {
      console.error(e);
      setError('That did not work. Nothing was changed.');
    }
    setConfirming(undefined);
  };

  return (
    <li className="flex items-center py-4">
      <div className="flex flex-1 flex-col">
        <h2 className="text-primary-800 dark:text-primary-200 text-lg leading-6">
          Records from before the update
        </h2>
        <p className="pt-2 text-sm text-gray-800 dark:text-gray-200">
          An update to Mere left an older copy of your records on this device.{' '}
          {status.expires
            ? 'It is deleted automatically about 30 days after the update, or you can delete it now to free up space.'
            : 'You can delete it to free up space.'}{' '}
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
        {status.changed && (
          <p
            role="status"
            className="pt-2 text-sm text-gray-800 dark:text-gray-200"
          >
            An older version of Mere changed this copy after the update. Those
            changes are not in the records you see now.{' '}
            {status.restoreMode && (
              <button
                type="button"
                className="underline"
                onClick={() => setConfirming('restore')}
              >
                Use the records from the older version
              </button>
            )}
          </p>
        )}
        {confirming === 'restore' && (
          <p
            role="alert"
            className="pt-2 text-sm text-red-500 dark:text-red-400"
          >
            This replaces the records in this version, including anything
            changed here since the update.{' '}
            {status.restoreMode === 'encrypted'
              ? 'Mere will then ask for the password you used in the older version.'
              : 'Those records are not protected with a password.'}{' '}
            <button
              type="button"
              className="underline"
              onClick={run(copyLegacyAgain, true)}
            >
              Replace my records
            </button>
          </p>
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
      {confirming === 'delete' ? (
        <button
          type="button"
          className={`${button} bg-red-600 hover:bg-red-700 focus:ring-red-500`}
          onClick={run(deleteLegacy, false)}
        >
          Delete permanently
        </button>
      ) : (
        <button
          type="button"
          className={`${button} bg-primary-600 hover:bg-primary-700 focus:ring-primary-500`}
          onClick={() => setConfirming('delete')}
        >
          Delete old copy
        </button>
      )}
    </li>
  );
}
