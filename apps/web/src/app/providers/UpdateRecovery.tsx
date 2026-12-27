// Without this screen, a user whose RxDB 13 records cannot be copied could not
// get past startup. It lets them try again, download the old records, or start
// with no records.

import { useState } from 'react';
import {
  downloadRxDb13Records,
  resetCopyAttempts,
  startEmpty,
} from '../../storage/recovery';
import type {
  DatabaseCredentials,
  EncryptionMode,
} from '../../storage/storageState';
import { useRunWithErrorMessage } from '../../shared/hooks/useRunWithErrorMessage';

type UpdateRecoveryProps = {
  mode: EncryptionMode;
  initialPassword: string;
};

export function UpdateRecovery({ mode, initialPassword }: UpdateRecoveryProps) {
  const [password, setPassword] = useState(initialPassword);
  const { run, busy, errorMessage } = useRunWithErrorMessage(
    'That did not work. Your records from before the update are still safe.',
  );
  const buttonClass =
    'bg-primary-700 hover:bg-primary-500 w-full rounded-md px-4 py-3 text-sm font-semibold text-white disabled:opacity-50';
  const credentials: DatabaseCredentials =
    mode === 'encrypted' ? { mode, password } : { mode };

  return (
    <div
      role="alert"
      className="mx-auto flex max-w-md flex-col gap-3 p-4 text-center text-gray-800 dark:text-gray-200"
    >
      <h2 className="text-xl font-semibold">
        The update could not finish on this device
      </h2>
      <p>Your records from before the update are safe and unchanged.</p>
      <button
        type="button"
        disabled={busy}
        className={buttonClass}
        onClick={() =>
          run(async () => {
            await resetCopyAttempts();
            window.location.reload();
          })
        }
      >
        Try again
      </button>
      {mode === 'encrypted' && (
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
        className={buttonClass}
        onClick={() => run(() => downloadRxDb13Records(credentials))}
      >
        Download my records
      </button>
      <p className="text-sm">
        The downloaded file is not protected with a password.
      </p>
      <button
        type="button"
        disabled={busy}
        className={buttonClass}
        onClick={() =>
          run(async () => {
            await startEmpty(mode);
            window.location.reload();
          })
        }
      >
        Start with no records (I will import a backup)
      </button>
      {errorMessage && <p>{errorMessage}</p>}
    </div>
  );
}
