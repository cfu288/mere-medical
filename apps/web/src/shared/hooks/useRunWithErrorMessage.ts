import { useState } from 'react';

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
