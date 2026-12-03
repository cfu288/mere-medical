import { useState } from 'react';
import type { Mode } from './storage/appState';
import { downloadLegacy, retryUpdate, startFresh } from './storage/recovery';

type UpdateRecoveryProps = {
  mode: Mode;
  /** the password just entered, for an encrypted user */
  password?: string;
  /** what failed, without any record content */
  details: string;
};

/**
 * Shown when the one-time move of records to the new storage keeps failing
 * on this device. The records from before the update are untouched, so every
 * action here is safe to try.
 */
export function UpdateRecovery({
  mode,
  password,
  details,
}: UpdateRecoveryProps) {
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState('');
  const run = (action: () => Promise<void>) => async () => {
    setBusy(true);
    setMessage('');
    try {
      await action();
    } catch (e) {
      console.error(e);
      setMessage(
        'That did not work. Your records from before the update are still safe.',
      );
    } finally {
      setBusy(false);
    }
  };
  const button =
    'bg-primary-700 hover:bg-primary-500 w-full rounded-md px-4 py-3 text-sm font-semibold text-white disabled:opacity-50';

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
        className={button}
        onClick={run(async () => {
          await retryUpdate();
          window.location.reload();
        })}
      >
        Try again
      </button>
      <button
        type="button"
        disabled={busy}
        className={button}
        onClick={run(async () => {
          const blob = await downloadLegacy(
            mode === 'encrypted' ? password : undefined,
          );
          const link = document.createElement('a');
          link.href = URL.createObjectURL(blob);
          link.download = `mere_records_before_update_${new Date().toISOString()}.json`;
          link.click();
          URL.revokeObjectURL(link.href);
        })}
      >
        Download my records
      </button>
      <button
        type="button"
        disabled={busy}
        className={button}
        onClick={run(async () => {
          await startFresh(mode);
          window.location.reload();
        })}
      >
        Start with no records (I will import a backup)
      </button>
      <button
        type="button"
        className="text-sm underline"
        onClick={() =>
          navigator.clipboard
            ?.writeText(details)
            .then(() => setMessage('Copied.'))
        }
      >
        Copy diagnostic details
      </button>
      {message && <p>{message}</p>}
    </div>
  );
}
