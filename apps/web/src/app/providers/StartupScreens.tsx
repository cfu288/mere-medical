import type { PropsWithChildren } from 'react';
import logo from '../../assets/img/white-logo.svg';
import type { OpeningStep } from '../../storage/rxDb13/copyRxDb13Records';
import type { EncryptionMode } from '../../storage/storageState';
import { AppLoadingSkeleton } from './AppLoadingSkeleton';
import type { StartupState } from './startupReducer';
import { UpdateRecovery } from './UpdateRecovery';

type PasswordFormProps = {
  password: string;
  onPasswordChange: (password: string) => void;
  onSubmitPassword: () => void;
};

/** Selects the screen for each startup state until the database is ready and the app replaces it. */
export function StartupScreen({
  state,
  ...passwordForm
}: PasswordFormProps & { state: StartupState }) {
  switch (state.status) {
    case 'checking-encryption':
      return <AppLoadingSkeleton ready={false} />;

    case 'locked':
      return <PasswordScreen {...passwordForm} error={state.error} />;

    case 'opening':
      return state.mode === 'encrypted' ? (
        <PasswordScreen {...passwordForm} />
      ) : (
        <AppLoadingSkeleton ready={false} />
      );

    case 'needs-recovery':
      return state.mode === 'encrypted' ? (
        <PasswordScreen {...passwordForm}>
          <UpdateRecovery
            credentials={{ mode: 'encrypted', password: passwordForm.password }}
            details={recoveryDetails(state.mode)}
          />
        </PasswordScreen>
      ) : (
        <div className="mobile-full-height flex flex-1 flex-col justify-center">
          <UpdateRecovery
            credentials={{ mode: 'plain' }}
            details={recoveryDetails(state.mode)}
          />
        </div>
      );

    case 'failed':
      return <FailedScreen message={state.message} />;

    case 'ready':
      return <AppLoadingSkeleton ready />;
  }
}

const recoveryDetails = (mode: EncryptionMode) =>
  `Mere ${MERE_APP_VERSION}; ${navigator.userAgent}; storage update failed twice; ${
    mode === 'encrypted' ? 'encrypted' : 'unencrypted'
  }`;

function PasswordScreen({
  password,
  onPasswordChange,
  onSubmitPassword,
  error,
  children,
}: PropsWithChildren<PasswordFormProps & { error?: string }>) {
  return (
    <div className="bg-primary mobile-full-height flex flex-1 flex-col justify-center">
      <div className="sm:mx-auto sm:w-full sm:max-w-md">
        <img className="mx-auto h-10 w-auto" src={logo} alt="Mere Logo" />
      </div>
      <div className="sm:max-w-[480px] mx-4 mt-10 sm:mx-auto sm:w-full">
        <div className="rounded-md bg-white dark:bg-gray-900 px-6 pb-10 pt-2 shadow-md sm:mx-4">
          <h2 className="my-6 text-center text-xl font-semibold text-gray-800 dark:text-gray-200">
            Enter your encryption password
          </h2>
          <form
            className="space-y-6"
            onSubmit={(e) => {
              e.preventDefault();
              onSubmitPassword();
            }}
          >
            <div>
              <label
                htmlFor="password"
                className="hidden text-sm font-medium leading-6 text-gray-900 dark:text-gray-100"
              >
                Password
              </label>
              <div className="">
                <input
                  placeholder="Password"
                  id="password"
                  name="password"
                  type="password"
                  autoComplete="current-password"
                  required
                  value={password}
                  onChange={(e) => {
                    onPasswordChange(e.target.value);
                  }}
                  className={`focus:ring-primary-600 block w-full rounded-md border-0 bg-gray-100 dark:bg-gray-800 py-3 text-gray-900 dark:text-gray-100 shadow-sm ring-1 ring-inset ring-gray-300 dark:ring-gray-600 placeholder:text-gray-700 dark:placeholder:text-gray-400 focus:ring-2 focus:ring-inset ${
                    password === '' ? 'italic' : ''
                  }`}
                />
              </div>
            </div>
            <div>
              <button
                type="submit"
                className="bg-primary-700 hover:bg-primary-500 focus-visible:outline-primary-600 flex w-full justify-center rounded-md px-3 py-3 text-sm font-semibold leading-6 text-white shadow-sm transition focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2"
              >
                Unlock
              </button>
            </div>
            {/* error message */}
            {error && (
              <div className="text-center text-red-500 dark:text-red-400">
                {error}
              </div>
            )}
          </form>
          {children}
        </div>
      </div>
    </div>
  );
}

function FailedScreen({ message }: { message: string }) {
  return (
    <div
      role="alert"
      className="mobile-full-height flex flex-1 flex-col items-center justify-center p-4 text-center text-red-500 dark:text-red-400"
    >
      {message}
      <button
        type="button"
        className="bg-primary-700 hover:bg-primary-500 mt-6 rounded-md px-4 py-3 text-sm font-semibold text-white"
        onClick={() => window.location.reload()}
      >
        Reload
      </button>
    </div>
  );
}

/** Covers the screen while waiting for previous-version tabs to close or copying RxDB 13 records; shows nothing on a normal start. */
export function UpdateProgress({ step }: { step: OpeningStep }) {
  switch (step.name) {
    case 'starting':
      return null;

    case 'waiting-for-tabs':
      return (
        <ProgressOverlay>
          <p className="text-lg font-semibold">Mere was updated</p>
          <p className="mt-2">
            Close the other Mere{' '}
            {step.tabs === 1 ? 'tab' : `tabs (${step.tabs})`} still running the
            previous version, so your records can be updated. If you just
            changed something there, wait a few seconds first. This page
            continues by itself.
          </p>
        </ProgressOverlay>
      );

    case 'copying':
      return (
        <ProgressOverlay>
          <p className="text-lg font-semibold">Updating your records</p>
          <p className="mt-2">
            This happens once. {step.copied.toLocaleString()} records moved so
            far.
          </p>
        </ProgressOverlay>
      );
  }
}

function ProgressOverlay({ children }: PropsWithChildren) {
  return (
    <div
      role="status"
      className="fixed inset-0 z-50 flex items-center justify-center bg-gray-900/70 p-6"
    >
      <div className="max-w-md rounded-lg bg-white dark:bg-gray-900 p-6 text-center text-gray-800 dark:text-gray-200 shadow-xl">
        {children}
      </div>
    </div>
  );
}
