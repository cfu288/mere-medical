import { useEffect, useState } from 'react';
import {
  copyLegacyAgain,
  deleteLegacy,
  legacyStatus,
  type LegacyStatus,
} from '../../../app/providers/storage/recovery';

const button =
  'relative ml-4 inline-flex flex-shrink-0 cursor-pointer items-center rounded-md border border-transparent px-4 py-2 text-sm font-bold text-white shadow-sm focus:outline-none focus:ring-2 focus:ring-offset-2';

/**
 * The copy of the records that the storage update left untouched. It is kept
 * until the user deletes it here; while it exists, the previous version of
 * Mere can still open it.
 */
export function LegacyDataSetting() {
  const [status, setStatus] = useState<LegacyStatus>({
    exists: false,
    changed: false,
    canRestore: false,
  });
  const [confirming, setConfirming] = useState<
    'delete' | 'restore' | undefined
  >();
  const [error, setError] = useState('');

  useEffect(() => {
    // Without a status there is nothing to offer, so the section stays hidden.
    legacyStatus().then(setStatus, () => undefined);
  }, []);

  if (!status.exists) return null;

  const run = (action: () => Promise<void>, reload: boolean) => async () => {
    setError('');
    try {
      await action();
      if (reload) window.location.reload();
      else setStatus({ exists: false, changed: false, canRestore: false });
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
          Mere moved your records to a new storage format and kept the old copy
          on this device. Once your records look right, delete it. After that,
          going back to the previous version of Mere would show no records, so
          export a backup first.
        </p>
        {status.changed && (
          <p
            role="status"
            className="pt-2 text-sm text-gray-800 dark:text-gray-200"
          >
            The previous version of Mere changed that copy after the update.
            Those changes are not in this version.{' '}
            {status.canRestore && (
              <button
                type="button"
                className="underline"
                onClick={() => setConfirming('restore')}
              >
                Use the records from the previous version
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
