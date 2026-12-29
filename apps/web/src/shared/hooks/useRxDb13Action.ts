import { useState } from 'react';
import { RxDb13PasswordError } from '../../storage/rxDb13/reader';
import { OtherTabsOpenError } from '../../storage/tabLock';

/**
 * Runs an async RxDB 13 recovery or settings action, tracking `busy` and
 * mapping password or open-tab errors to `errorMessage`.
 */
export function useRxDb13Action(failureMessage: string) {
  const [busy, setBusy] = useState(false);
  const [errorMessage, setErrorMessage] = useState('');

  const run = async (action: () => Promise<void>) => {
    setBusy(true);
    setErrorMessage('');
    try {
      await action();
    } catch (error) {
      console.error(error);
      if (error instanceof RxDb13PasswordError) {
        setErrorMessage('That password is not correct.');
      } else if (error instanceof OtherTabsOpenError) {
        setErrorMessage('Close other Mere tabs, then try again.');
      } else {
        setErrorMessage(failureMessage);
      }
    } finally {
      setBusy(false);
    }
  };

  return { run, busy, errorMessage };
}
