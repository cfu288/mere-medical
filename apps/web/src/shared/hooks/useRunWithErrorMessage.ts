import { useState } from 'react';

/**
 * Wraps an async action with busy and error state. Uses `failureMessage` on
 * error, except for `RxDb13PasswordError`.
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
