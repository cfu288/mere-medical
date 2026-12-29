import { useEffect, useState } from 'react';
import { Modal } from '../../../shared/components/Modal';
import { ModalHeader } from '../../../shared/components/ModalHeader';
import { useRxDb13Action } from '../../../shared/hooks/useRxDb13Action';
import {
  deleteRxDb13Records,
  downloadRxDb13Records,
  getRxDb13Copies,
  type RxDb13Copy,
} from '../../../storage/recovery';
import type { DatabaseCredentials } from '../../../storage/storageState';

export function RxDb13DataSetting() {
  const [copies, setCopies] = useState<RxDb13Copy[]>([]);

  const loadCopies = async () => setCopies(await getRxDb13Copies());

  useEffect(() => {
    loadCopies().catch(console.error);
  }, []);

  return copies.map((copy) => (
    <RxDb13CopySetting key={copy.mode} copy={copy} onDeleted={loadCopies} />
  ));
}

type RxDb13CopySettingProps = {
  copy: RxDb13Copy;
  onDeleted: () => Promise<void>;
};

function RxDb13CopySetting({ copy, onDeleted }: RxDb13CopySettingProps) {
  const [isConfirmingDelete, setIsConfirmingDelete] = useState(false);
  const [password, setPassword] = useState('');
  const { run, busy, errorMessage } = useRxDb13Action(
    'That did not work. Please try again.',
  );
  const credentials: DatabaseCredentials =
    copy.mode === 'encrypted'
      ? { mode: 'encrypted', password }
      : { mode: 'plain' };

  const deleteCopy = async () => {
    await run(async () => {
      await deleteRxDb13Records(copy.mode);
      await onDeleted();
    });
    setIsConfirmingDelete(false);
  };

  const closeDialog = () => {
    if (!busy) {
      setIsConfirmingDelete(false);
    }
  };

  const deleteLabel = copy.isCopied
    ? 'Delete old copy'
    : 'Delete older records';

  return (
    <li className="flex items-center py-4">
      <div className="flex flex-1 flex-col">
        <h2 className="text-primary-800 dark:text-primary-200 text-lg leading-6">
          Records from before the update
        </h2>
        <OldCopyDescription copy={copy} />
        <div className="pt-2 text-sm text-gray-800 dark:text-gray-200">
          {copy.mode === 'encrypted' && (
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
        setOpen={closeDialog}
        overflowHidden
        overflowXHidden
      >
        <ModalHeader
          title={deleteLabel}
          subtitle={getDeleteWarning(copy)}
          setClose={closeDialog}
        />
        <div className="m-4 flex justify-end">
          <button
            type="button"
            disabled={busy}
            className="inline-flex justify-center rounded-md border border-gray-300 bg-white px-4 py-2 text-sm font-medium text-gray-800 shadow-sm hover:bg-gray-50 dark:border-gray-600 dark:bg-gray-900 dark:text-gray-200 dark:hover:bg-gray-800"
            onClick={closeDialog}
          >
            Cancel
          </button>
          <button
            type="button"
            disabled={busy}
            className="ml-3 inline-flex justify-center rounded-md border border-red-300 bg-red-500 px-4 py-2 text-sm font-medium text-white shadow-sm hover:bg-red-600 disabled:opacity-50 dark:border-red-700"
            onClick={deleteCopy}
          >
            Delete permanently
          </button>
        </div>
      </Modal>
    </li>
  );
}

function OldCopyDescription({ copy }: { copy: RxDb13Copy }) {
  if (copy.isCopied) {
    return (
      <>
        <p className="pt-2 text-sm text-gray-800 dark:text-gray-200">
          Mere already copied these older records at the update. Mere tries to
          remove them on its own when it opens, or you can delete them now.
        </p>
        {copy.isUnprotected && <UnprotectedWarning />}
      </>
    );
  }
  if (copy.isUnprotected) {
    return (
      <>
        <p
          role="status"
          className="pt-2 text-sm text-gray-800 dark:text-gray-200"
        >
          This copy has no password and may have been left on your device when a
          password was turned on in an older version of Mere. Mere has not
          compared it with the records you see now, so it may hold records found
          nowhere else. Downloading it first keeps a separate file. Importing
          that file as a backup replaces the records you see now.
        </p>
        <UnprotectedWarning />
      </>
    );
  }
  return (
    <p role="status" className="pt-2 text-sm text-gray-800 dark:text-gray-200">
      These older records were never copied into Mere, or they changed in an
      older version of Mere after the update. Any records or changes here are
      not shown in Mere, and this may be your only copy. To bring them back,
      download them below and import the file as a backup. Importing replaces
      the records you see now. This notice stays until you delete them, which
      removes them permanently.
    </p>
  );
}

function UnprotectedWarning() {
  return (
    <p role="status" className="pt-2 text-sm text-red-500 dark:text-red-400">
      Your password does not protect these older records. Anyone who can read
      the files on this device can read them until they are deleted.
    </p>
  );
}

function getDeleteWarning(copy: RxDb13Copy): string {
  if (copy.isCopied) {
    return 'These older records were already copied into Mere. Deleting this old copy removes it permanently.';
  }
  if (copy.isUnprotected) {
    return 'Mere has not compared these records with what you see now, and this copy may hold records found nowhere else. Deleting removes them permanently, or you can cancel and download them first.';
  }
  return 'Mere has not compared these records with what you see now, and they may be your only copy. Deleting removes them permanently, or you can cancel and download them first.';
}
