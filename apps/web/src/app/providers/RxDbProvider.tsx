/* eslint-disable react/jsx-no-useless-fragment */
import React, {
  PropsWithChildren,
  useContext,
  useEffect,
  useReducer,
  useRef,
  useState,
} from 'react';
import { RxDatabase } from 'rxdb';
import { Transition } from '@headlessui/react';
import { useNotificationDispatch } from './NotificationProvider';
import { AppLoadingSkeleton } from './AppLoadingSkeleton';
import logo from '../../assets/img/white-logo.svg';
import { useLocalConfig, useUpdateLocalConfig } from './LocalConfigProvider';
import { DatabaseCollections } from './DatabaseCollections';
import { openErrorMessage, startupReducer } from './startupReducer';
import { UpdateRecovery } from './UpdateRecovery';
import {
  prepareBackup,
  replaceWithBackup,
  writeBackup,
} from '../../storage/backup';
import { databaseCollections } from '../../storage/collections';
import type { CollectionSpec } from '../../storage/legacy/reader';
import { watchOldTabs } from '../../storage/oldTabs';
import {
  closeDatabase,
  damagedRecords,
  destroyDatabase,
  flushDatabase,
  openDemoDatabase,
} from '../../storage/database';
import {
  commitDatabase,
  createReplacementDatabase,
  openAppDatabase,
  selectedMode,
} from '../../storage/openDatabase';
import { legacyStatus } from '../../storage/recovery';
import type { Access, Mode } from '../../storage/storageState';
import {
  holdShared,
  listenForReload,
  withExclusive,
} from '../../storage/tabLock';

export { databaseCollections };

listenForReload();
watchOldTabs();

export const RxDbContext = React.createContext<
  RxDatabase<DatabaseCollections> | undefined
>(undefined);

type RxDbProviderProps = PropsWithChildren<unknown>;

export async function handleJSONDataImport(
  jsonString: string,
  db: RxDatabase<DatabaseCollections>,
): Promise<string> {
  let prepared;
  try {
    prepared = await prepareBackup(
      JSON.parse(jsonString),
      databaseCollections as unknown as Record<string, CollectionSpec>,
    );
  } catch (e) {
    console.error(e);
    throw Error(
      'There was an error importing your data: ' + (e as Error).message,
    );
  }
  try {
    if (db.storage.name.endsWith('memory')) {
      const count = await replaceWithBackup(
        db,
        prepared,
        databaseCollections as unknown as Record<string, CollectionSpec>,
      );
      return `${count} documents were successfully imported`;
    }
    const count = await withExclusive(async () => {
      const replacement = await createReplacementDatabase(db);
      try {
        const written = await writeBackup(replacement, prepared);
        await flushDatabase(replacement);
        await commitDatabase(replacement);
        await closeDatabase(db);
        return written;
      } catch (e) {
        await destroyDatabase(replacement).catch(console.error);
        throw e;
      }
    });
    return `${count} documents were successfully imported`;
  } catch (e) {
    console.error(e);
    throw Error(
      'There was an error importing your data: ' + (e as Error).message,
    );
  }
}

async function loadDemoData(db: RxDatabase<DatabaseCollections>) {
  const data = await fetch('/assets/demo.json');
  const json = await data.json();
  const message = await handleJSONDataImport(JSON.stringify(json), db);
  return message;
}

export function RxDbProvider(props: RxDbProviderProps) {
  const [state, dispatch] = useReducer(
    startupReducer,
    IS_DEMO === 'enabled'
      ? { status: 'opening', step: { name: 'starting' } }
      : { status: 'finding-mode' },
  );
  const notifyDispatch = useNotificationDispatch();
  const [password, setPassword] = useState<string>('');
  const localConfig = useLocalConfig();
  const updateLocalConfig = useUpdateLocalConfig();
  const mode: Mode =
    localConfig.use_encrypted_database === true ? 'encrypted' : 'plain';

  // Stops a double click from opening the database twice before React re-renders.
  const openStarted = useRef(false);
  const startupReady = useRef<Promise<void>>(Promise.resolve());

  const tellAboutRecords = async (damaged = 0) => {
    const older = await legacyStatus().catch((e) => {
      console.error(e);
      return undefined;
    });
    const notes = [];
    if (damaged > 0) {
      notes.push(
        `${damaged} records could not be read. Sync your connections to fetch them again.`,
      );
    }
    if (older?.unprotected) {
      notes.push(
        'An older copy of your records on this device is not protected by your password. See "Records from before the update" in Settings.',
      );
    } else if (older?.uncopiedMode) {
      notes.push(
        'An older version of Mere saved records on this device that are not shown here. See "Records from before the update" in Settings.',
      );
    }
    if (!notes.length) return;
    notifyDispatch({
      type: 'set_notification',
      message: notes.join(' '),
      variant: 'error',
    });
  };

  const open = (access: Access) => {
    if (openStarted.current) return;
    openStarted.current = true;
    dispatch({ type: 'OPEN' });
    startupReady.current
      .then(() =>
        openAppDatabase(access, (step) => dispatch({ type: 'PROGRESS', step })),
      )
      .then((db) => {
        setPassword('');
        dispatch({ type: 'OPENED', db });
        tellAboutRecords(damagedRecords(db)).catch(console.error);
      })
      .catch((error) => {
        console.error(error);
        openStarted.current = false;
        if (
          ['ModeChangeLostError', 'ModeChangedError'].includes(
            (error as Error)?.name,
          )
        ) {
          window.location.reload();
          return;
        }
        dispatch({ type: 'OPEN_FAILED', mode: access.mode, error });
      });
  };

  useEffect(() => {
    if (IS_DEMO === 'enabled') {
      openDemoDatabase()
        .then(async (db) => {
          try {
            await loadDemoData(db);
            notifyDispatch({
              type: 'set_notification',
              message: `Welcome to the Mere Medical demo! We have added some test data for you. Some features are disabled while in demo mode.`,
              variant: 'success',
            });
          } catch (error) {
            notifyDispatch({
              type: 'set_notification',
              message: (error as Error).message,
              variant: 'error',
            });
          }
          dispatch({ type: 'OPENED', db });
        })
        .catch((error) => {
          console.error(error);
          dispatch({ type: 'OPEN_FAILED', mode: 'plain', error });
        });
      return;
    }
    if (window.isSecureContext === false) {
      dispatch({
        type: 'CANNOT_START',
        message:
          'Mere needs a secure address (https://, or localhost) to store your records. Open it over HTTPS.',
      });
      return;
    }
    startupReady.current = holdShared()
      .then(() => selectedMode(mode === 'encrypted'))
      .then((durable) => {
        if (durable !== mode) {
          updateLocalConfig({
            use_encrypted_database: durable === 'encrypted',
          });
        }
        dispatch({ type: 'MODE_FOUND', mode: durable });
        if (durable === 'plain') open({ mode: 'plain' });
      });
    startupReady.current.catch((error) => {
      console.error(error);
      dispatch({
        type: 'CANNOT_START',
        message: openErrorMessage(error, mode),
      });
    });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const recovery = state.status === 'needs-recovery' && (
    <UpdateRecovery
      access={mode === 'encrypted' ? { mode, password } : { mode }}
      details={`Mere ${MERE_APP_VERSION}; ${navigator.userAgent}; storage update failed twice; ${
        mode === 'encrypted' ? 'encrypted' : 'unencrypted'
      }`}
    />
  );

  return (
    <>
      {state.status === 'opening' && state.step.name !== 'starting' && (
        <div
          role="status"
          className="fixed inset-0 z-50 flex items-center justify-center bg-gray-900/70 p-6"
        >
          <div className="max-w-md rounded-lg bg-white dark:bg-gray-900 p-6 text-center text-gray-800 dark:text-gray-200 shadow-xl">
            {state.step.name === 'waiting-for-tabs' ? (
              <>
                <p className="text-lg font-semibold">Mere was updated</p>
                <p className="mt-2">
                  Close the other Mere{' '}
                  {state.step.tabs === 1 ? 'tab' : `tabs (${state.step.tabs})`}{' '}
                  still running the previous version, so your records can be
                  updated. If you just changed something there, wait a few
                  seconds first. This page continues by itself.
                </p>
              </>
            ) : (
              <>
                <p className="text-lg font-semibold">Updating your records</p>
                <p className="mt-2">
                  This happens once. {state.step.copied.toLocaleString()}{' '}
                  records moved so far.
                </p>
              </>
            )}
          </div>
        </div>
      )}
      {/* Transition added to avoid flash of white  */}
      <Transition
        as="div"
        show={state.status !== 'ready'}
        appear={true}
        enter="transition-opacity duration-150"
        enterFrom="opacity-0"
        enterTo="opacity-100"
        leave="transition-opacity ease-linear duration-75"
        leaveFrom="opacity-100"
        leaveTo="opacity-[.99]"
      >
        {mode === 'encrypted' && state.status !== 'failed' ? (
          <>
            {state.status === 'ready' ? (
              <AppLoadingSkeleton ready />
            ) : (
              <div className="bg-primary mobile-full-height flex flex-1 flex-col justify-center">
                <div className="sm:mx-auto sm:w-full sm:max-w-md">
                  <img
                    className="mx-auto h-10 w-auto"
                    src={logo}
                    alt="Mere Logo"
                  />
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
                        open({ mode: 'encrypted', password });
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
                              setPassword(e.target.value);
                              dispatch({ type: 'PASSWORD_EDITED' });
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
                      {state.status === 'locked' && state.error && (
                        <div className="text-center text-red-500 dark:text-red-400">
                          {state.error}
                        </div>
                      )}
                    </form>
                    {recovery}
                  </div>
                </div>
              </div>
            )}
          </>
        ) : recovery ? (
          <div className="mobile-full-height flex flex-1 flex-col justify-center">
            {recovery}
          </div>
        ) : state.status === 'failed' ? (
          <div
            role="alert"
            className="mobile-full-height flex flex-1 flex-col items-center justify-center p-4 text-center text-red-500 dark:text-red-400"
          >
            {state.message}
            <button
              type="button"
              className="bg-primary-700 hover:bg-primary-500 mt-6 rounded-md px-4 py-3 text-sm font-semibold text-white"
              onClick={() => window.location.reload()}
            >
              Reload
            </button>
          </div>
        ) : (
          <AppLoadingSkeleton ready={state.status === 'ready'} />
        )}
      </Transition>
      {state.status === 'ready' && (
        <RxDbContext.Provider value={state.db}>
          {props.children}
        </RxDbContext.Provider>
      )}
    </>
  );
}

export function useRxDb() {
  const context = useContext(RxDbContext);
  if (context === undefined) {
    throw new Error('useRxDb must be used within a RxDbProvider');
  }
  return context;
}
