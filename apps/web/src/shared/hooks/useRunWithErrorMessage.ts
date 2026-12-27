import { useState } from 'react';

/**
 * Runs an async button action and provides a busy state and error message.
 * Catches errors and overrides your failure message with a built-in one if
 * the user enters a wrong password for RxDB 13 records.
 */
export function useRunWithErrorMessage(failureMessage: string) {
  const [busy, setBusy] = useState(false);
  const [errorMessage, setErrorMessage] = useState('');

  const run = async (action: () => Promise<void>) => {
    setBusy(true);
    setErrorMessage('');
    try {
      await action();
    } catch (error) {
      console.error(error);
      setErrorMessage(
        (error as Error)?.name === 'RxDb13PasswordError'
          ? 'That password is not correct.'
          : failureMessage,
      );
    } finally {
      setBusy(false);
    }
  };

  return { run, busy, errorMessage };
}
