import { useEffect, useState } from 'react';
import { Modal } from '../../../shared/components/Modal';
import { ModalHeader } from '../../../shared/components/ModalHeader';
import { useRunWithErrorMessage } from '../../../shared/hooks/useRunWithErrorMessage';
import {
  deleteRxDb13Records,
  downloadRxDb13Records,
  getRxDb13DatabaseStatus,
  type RxDb13DatabaseStatus,
} from '../../../storage/recovery';
import type { DatabaseCredentials } from '../../../storage/storageState';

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
    status.mode === 'encrypted'
      ? { mode: 'encrypted', password }
      : { mode: 'plain' };

  const deleteOldCopy = async () => {
    await run(async () => {
      await deleteRxDb13Records(status.mode);
      setStatus(await getRxDb13DatabaseStatus());
    });
    setIsConfirmingDelete(false);
  };

  const deleteLabel = status.isCopied
    ? 'Delete old copy'
    : 'Delete older records';
  const deleteWarning = status.isCopied
    ? 'Every record in this old copy is already in Mere. Deleting it removes it from this device permanently.'
    : 'These records are not in Mere and may be your only copy. Deleting them removes them permanently. You can cancel and download them first.';

  return (
    <li className="flex items-center py-4">
      <div className="flex flex-1 flex-col">
        <h2 className="text-primary-800 dark:text-primary-200 text-lg leading-6">
          Records from before the update
        </h2>
        {status.isCopied && (
          <p className="pt-2 text-sm text-gray-800 dark:text-gray-200">
            An update to Mere left an older copy of your records on this device.
            Mere tries to remove it on its own when it opens, or you can delete
            it now. Only an older version of Mere needs it.
          </p>
        )}
        {status.unprotected && (
          <p
            role="status"
            className="pt-2 text-sm text-red-500 dark:text-red-400"
          >
            Your password does not protect this older copy. Anyone who can read
            the files on this device can read it until it is deleted.
          </p>
        )}
        {!status.isCopied && (
          <div className="pt-2 text-sm text-gray-800 dark:text-gray-200">
            <p role="status">
              These records are from before the update and were not copied into
              Mere. They may be your only copy. To bring them back, download
              them below and import the file as a backup. Importing replaces the
              records you see now. Deleting the older records removes them
              permanently.
            </p>
            {status.mode === 'encrypted' && (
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
      <button
        type="button"
        disabled={busy}
        className="bg-primary-600 hover:bg-primary-700 focus:ring-primary-500 relative ml-4 inline-flex flex-shrink-0 cursor-pointer items-center rounded-md border border-transparent px-4 py-2 text-sm font-bold text-white shadow-sm focus:outline-none focus:ring-2 focus:ring-offset-2 disabled:opacity-50"
        onClick={() => setIsConfirmingDelete(true)}
      >
        {deleteLabel}
      </button>
      <Modal
        open={isConfirmingDelete}
        setOpen={setIsConfirmingDelete}
        overflowHidden
        overflowXHidden
      >
        <ModalHeader
          title={deleteLabel}
          subtitle={deleteWarning}
          setClose={setIsConfirmingDelete}
        />
        <div className="m-4 flex justify-end">
          <button
            type="button"
            className="inline-flex justify-center rounded-md border border-gray-300 bg-white px-4 py-2 text-sm font-medium text-gray-800 shadow-sm hover:bg-gray-50 dark:border-gray-600 dark:bg-gray-900 dark:text-gray-200 dark:hover:bg-gray-800"
            onClick={() => setIsConfirmingDelete(false)}
          >
            Cancel
          </button>
          <button
            type="button"
            disabled={busy}
            className="ml-3 inline-flex justify-center rounded-md border border-red-300 bg-red-500 px-4 py-2 text-sm font-medium text-white shadow-sm hover:bg-red-600 disabled:opacity-50 dark:border-red-700"
            onClick={deleteOldCopy}
          >
            Delete permanently
          </button>
        </div>
      </Modal>
    </li>
  );
}
