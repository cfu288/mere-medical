import { useState } from 'react';

/**
 * Shows the user when a button action fails, because an error in a click
 * handler would otherwise reach only the console. A wrong password for RxDB 13
 * records shows its own message instead of yours, so the user knows to type it
 * again.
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
      const isWrongPassword = (error as Error)?.name === 'RxDb13PasswordError';
      const message = isWrongPassword
        ? 'That password is not correct.'
        : failureMessage;
      setErrorMessage(message);
    } finally {
      setBusy(false);
    }
  };

  return { run, busy, errorMessage };
}
