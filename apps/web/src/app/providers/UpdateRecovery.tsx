import { useState } from 'react';
import {
  downloadRxDb13Records,
  resetCopyAttempts,
  startEmpty,
} from '../../storage/recovery';
import { RxDb13PasswordError } from '../../storage/rxDb13/reader';
import type {
  DatabaseCredentials,
  EncryptionMode,
} from '../../storage/storageState';
import { useRunWithErrorMessage } from '../../shared/hooks/useRunWithErrorMessage';

const panelClass =
  'mx-auto flex max-w-md flex-col gap-3 p-4 text-center text-gray-800 dark:text-gray-200';
const mainButtonClass =
  'bg-primary-700 hover:bg-primary-500 w-full rounded-md px-4 py-3 text-sm font-semibold text-white disabled:opacity-50';
const plainButtonClass =
  'w-full rounded-md border border-gray-300 px-4 py-3 text-sm font-semibold hover:bg-gray-100 disabled:opacity-50 dark:border-gray-600 dark:hover:bg-gray-800';

type UpdateRecoveryProps = {
  mode: EncryptionMode;
  initialPassword: string;
};

export function UpdateRecovery({ mode, initialPassword }: UpdateRecoveryProps) {
  const [password, setPassword] = useState(initialPassword);
  const [isPasswordWrong, setIsPasswordWrong] = useState(false);
  const [isConfirmingEmpty, setIsConfirmingEmpty] = useState(false);
  const saving = useRunWithErrorMessage(
    'Could not save the file. If this device is low on storage space, freeing some space and trying again may help.',
  );
  const opening = useRunWithErrorMessage(
    'That did not work. Your earlier records are still safe on this device.',
  );
  const busy = saving.busy || opening.busy;
  const credentials: DatabaseCredentials =
    mode === 'encrypted' ? { mode, password } : { mode };

  const tryAgain = async () => {
    await resetCopyAttempts();
    window.location.reload();
  };

  const saveRecords = async () => {
    try {
      await downloadRxDb13Records(credentials);
    } catch (error) {
      if (error instanceof RxDb13PasswordError) {
        setIsPasswordWrong(true);
      }
      throw error;
    }
  };

  const openEmpty = async () => {
    await startEmpty(mode);
    window.location.reload();
  };

  if (isConfirmingEmpty) {
    return (
      <div role="alert" className={panelClass}>
        <h2 className="text-xl font-semibold">Open Mere with no records?</h2>
        <p>
          When Mere opens, you will see no records. Mere will not move your
          earlier records on its own.
        </p>
        <p>
          Your earlier records are not deleted. They stay saved on this device.
        </p>
        <p>
          To get them back into Mere, go to Settings and look under
          &quot;Records from before the update&quot;. Download your earlier
          records there, then import that file as a backup in Settings.
          Importing that file will replace any records you add after starting
          empty.
        </p>
        {mode === 'encrypted' && (
          <p>
            The password you enter on the next screen will become the password
            for your new records.
          </p>
        )}
        <button
          type="button"
          disabled={busy}
          className={mainButtonClass}
          onClick={() => setIsConfirmingEmpty(false)}
        >
          Go back
        </button>
        <button
          type="button"
          disabled={busy}
          className={plainButtonClass}
          onClick={() => opening.run(openEmpty)}
        >
          Open with no records
        </button>
        {opening.errorMessage && <p>{opening.errorMessage}</p>}
      </div>
    );
  }

  return (
    <div role="alert" className={panelClass}>
      <h2 className="text-xl font-semibold">
        Your records could not move after the update
      </h2>
      <p>Your earlier records are safe and unchanged on this device.</p>
      <p>
        If this device is low on storage space, freeing some space may help.
        Then try again.
      </p>
      <button
        type="button"
        disabled={busy}
        className={mainButtonClass}
        onClick={() => opening.run(tryAgain)}
      >
        Try again
      </button>
      {opening.errorMessage && <p>{opening.errorMessage}</p>}
      {isPasswordWrong && (
        <input
          type="password"
          autoComplete="current-password"
          aria-label="Password for your records"
          placeholder="Password for your records"
          className="block w-full rounded-md border border-gray-300 bg-white p-3 dark:border-gray-600 dark:bg-gray-900"
          value={password}
          onChange={(event) => setPassword(event.target.value)}
        />
      )}
      <button
        type="button"
        disabled={busy}
        className={plainButtonClass}
        onClick={() => saving.run(saveRecords)}
      >
        Save records to a file
      </button>
      <p className="text-sm">
        This file has no password, so keep it somewhere private.
      </p>
      {saving.errorMessage && <p>{saving.errorMessage}</p>}
      <button
        type="button"
        disabled={busy}
        className="mt-4 p-2 text-sm underline disabled:opacity-50"
        onClick={() => setIsConfirmingEmpty(true)}
      >
        Open Mere with no records
      </button>
    </div>
  );
}
