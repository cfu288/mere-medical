/* eslint-disable react/jsx-no-useless-fragment */
import React, {
  PropsWithChildren,
  useContext,
  useEffect,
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
import { UpdateRecovery } from './UpdateRecovery';
import {
  prepareBackup,
  replaceWithBackup,
  writeBackup,
} from './storage/backup';
import { databaseCollections } from './storage/collections';
import type { CollectionSpec } from './storage/legacy/reader';
import { watchOldTabs } from './storage/oldTabs';
import {
  collectionCounts,
  commitDatabase,
  createReplacementDatabase,
  damagedRecords,
  destroyDatabase,
  flushDatabase,
  openAppDatabase,
  openDemoDatabase,
  selectedMode,
} from './storage/openDatabase';
import { holdShared, listenForReload, withExclusive } from './storage/tabLock';

export { databaseCollections };

listenForReload();
watchOldTabs();

export const RxDbContext = React.createContext<
  RxDatabase<DatabaseCollections> | undefined
>(undefined);

type RxDbProviderProps = PropsWithChildren<unknown>;

/**
 * Replaces everything in the database with a backup file.
 * The whole backup is checked and migrated in memory first, so a backup this
 * version cannot read changes nothing. The replacement is built beside the
 * current records and takes their place at the reload that follows.
 * @returns a message with the number of imported documents
 */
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
    // The demo database lives in memory only: replace its records in place.
    if (db.storage.name === 'memory') {
      const count = await replaceWithBackup(
        db,
        prepared,
        databaseCollections as unknown as Record<string, CollectionSpec>,
      );
      return `${count} documents were successfully imported`;
    }
    // Build the replacement beside the current database and select it only when it is complete, so a
    // failed or interrupted import changes nothing. No other tab may write meanwhile.
    const count = await withExclusive(async () => {
      const replacement = await createReplacementDatabase(db);
      try {
        const written = await writeBackup(replacement, prepared);
        await flushDatabase(replacement);
        await commitDatabase(replacement, await collectionCounts(replacement));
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

function openErrorMessage(err: unknown, encrypted: boolean): string {
  const text = `${(err as Error)?.name} ${(err as Error)?.message}`;
  switch ((err as Error)?.name) {
    case 'WrongPasswordError':
    case 'LegacyPasswordError':
      return 'That password is not correct.';
    case 'DamagedDatabaseError':
      return 'Your password is correct, but the database is damaged and cannot be opened.';
    case 'OldTabsOpenError':
    case 'OtherTabsOpenError':
      return 'Close other Mere tabs, then reload this page.';
    default:
      if (/quota/i.test(text)) {
        return 'Your device is out of storage for Mere. Free some space and try again. Nothing was changed.';
      }
      return encrypted
        ? 'There was an error decrypting your records with the provided password.'
        : 'There was an error initializing the database. Please try again.';
  }
}

async function loadDemoData(db: RxDatabase<DatabaseCollections>) {
  const data = await fetch('/assets/demo.json');
  const json = await data.json();
  const message = await handleJSONDataImport(JSON.stringify(json), db);
  return message;
}

type DbState =
  | { status: 'idle' }
  | { status: 'opening' }
  | { status: 'ready'; db: RxDatabase<DatabaseCollections> }
  | { status: 'error'; message: string; recover?: boolean };

export function RxDbProvider(props: RxDbProviderProps) {
  const [state, setState] = useState<DbState>({ status: 'idle' });
  const notifyDispatch = useNotificationDispatch();
  const [password, setPassword] = useState<string>('');
  const localConfig = useLocalConfig();
  const updateLocalConfig = useUpdateLocalConfig();
  // The durable mode, known once this tab holds the app lock (a change in another tab finishes first).
  const [modeKnown, setModeKnown] = useState(IS_DEMO === 'enabled');
  // Tabs still on the previous version while this one waits to move the records.
  const [oldTabs, setOldTabs] = useState(0);
  const [copied, setCopied] = useState(0);
  const encrypted = localConfig.use_encrypted_database === true;

  // This tab opens a database once: an encryption change flips the setting before it reloads, and opening
  // the other mode then would run its start-up cleanup in the middle of the change.
  const opening = useRef(false);

  // Said once, on the start that moved the records from before the update.
  const moved = useRef(0);
  const hooks = {
    onOldTabs: setOldTabs,
    onCopied: (count: number) => {
      moved.current = count;
      setCopied(count);
    },
  };
  const tellAboutTheMove = () => {
    if (moved.current === 0) return;
    notifyDispatch({
      type: 'set_notification',
      message:
        'Your records were moved to a new storage format. The copy from before the update is kept on this device until you delete it in Settings.',
      variant: 'success',
    });
  };

  const failed = (err: unknown) => {
    console.error(err);
    opening.current = false;
    // The durable record now selects the previous mode again; start over from it.
    if (
      ['ModeChangeLostError', 'ModeChangedError'].includes((err as Error)?.name)
    ) {
      window.location.reload();
      return;
    }
    setState((current) =>
      // Keep the app on screen if the user changes the encryption setting.
      current.status === 'ready'
        ? current
        : {
            status: 'error',
            message: openErrorMessage(err, encrypted),
            recover: (err as Error)?.name === 'UpdateFailedError',
          },
    );
  };

  const submitPassword = (password: string) => {
    if (opening.current) return;
    opening.current = true;
    setState({ status: 'opening' });
    openAppDatabase(password, hooks)
      .then((db) => {
        setPassword('');
        setState({ status: 'ready', db });
        tellAboutTheMove();
        const damaged = damagedRecords(db);
        if (damaged > 0) {
          notifyDispatch({
            type: 'set_notification',
            message: `${damaged} records could not be read. Sync your connections to fetch them again.`,
            variant: 'error',
          });
        }
      })
      .catch(failed);
  };

  useEffect(() => {
    if (IS_DEMO === 'enabled') return;
    // Browsers only offer the storage, lock and crypto APIs Mere needs on HTTPS or localhost.
    if (window.isSecureContext === false) {
      setState({
        status: 'error',
        message:
          'Mere needs a secure address (https://, or localhost) to store your records. Open it over HTTPS.',
      });
      return;
    }
    holdShared()
      .then(() => selectedMode(localConfig.use_encrypted_database === true))
      .then((mode) => {
        const durable = mode === 'encrypted';
        // localStorage can lose the setting on a crash; the durable record wins.
        if (durable !== (localConfig.use_encrypted_database === true)) {
          updateLocalConfig({ use_encrypted_database: durable });
        }
        setModeKnown(true);
      })
      .catch(failed);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  useEffect(() => {
    const keepReady = (next: DbState) => (current: DbState) =>
      current.status === 'ready' ? current : next;
    if (IS_DEMO === 'enabled') {
      // If this is a demo instance, load the demo data
      setState(keepReady({ status: 'opening' }));
      openDemoDatabase().then((db) => {
        loadDemoData(db)
          .then(() => {
            notifyDispatch({
              type: 'set_notification',
              message: `Welcome to the Mere Medical demo! We have added some test data for you. Some features are disabled while in demo mode.`,
              variant: 'success',
            });
            setState({ status: 'ready', db });
          })
          .catch((error) => {
            notifyDispatch({
              type: 'set_notification',
              message: (error as Error).message,
              variant: 'error',
            });
            setState({ status: 'ready', db });
          });
      }, failed);
    } else if (modeKnown && localConfig.use_encrypted_database === false) {
      // If not demo and not encrypted, load unencrypted db
      if (opening.current) return;
      opening.current = true;
      setState(keepReady({ status: 'opening' }));
      openAppDatabase(undefined, hooks)
        .then((db) => {
          setState(keepReady({ status: 'ready', db }));
          tellAboutTheMove();
        })
        .catch(failed);
    }
    // Encrypted db is not automatically loaded, handled in submitPassword
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [localConfig.use_encrypted_database, notifyDispatch, modeKnown]);

  const recovery = state.status === 'error' && state.recover && (
    <UpdateRecovery
      mode={encrypted ? 'encrypted' : 'plain'}
      password={password}
      details={`Mere ${MERE_APP_VERSION}; ${navigator.userAgent}; storage update failed twice; ${
        encrypted ? 'encrypted' : 'unencrypted'
      }`}
    />
  );

  return (
    <>
      {state.status === 'opening' && (oldTabs > 0 || copied > 0) && (
        <div
          role="status"
          className="fixed inset-0 z-50 flex items-center justify-center bg-gray-900/70 p-6"
        >
          <div className="max-w-md rounded-lg bg-white dark:bg-gray-900 p-6 text-center text-gray-800 dark:text-gray-200 shadow-xl">
            {oldTabs > 0 ? (
              <>
                <p className="text-lg font-semibold">Mere was updated</p>
                <p className="mt-2">
                  Close the other Mere{' '}
                  {oldTabs === 1 ? 'tab' : `tabs (${oldTabs})`} still running
                  the previous version, so your records can be updated. If you
                  just changed something there, wait a few seconds first. This
                  page continues by itself.
                </p>
              </>
            ) : (
              <>
                <p className="text-lg font-semibold">Updating your records</p>
                <p className="mt-2">
                  This happens once. {copied.toLocaleString()} records moved so
                  far.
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
        {localConfig.use_encrypted_database === true ? (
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
                        submitPassword(password);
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
                              state.status === 'error' &&
                                setState({ status: 'idle' });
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
                      {state.status === 'error' && !state.recover && (
                        <div className="text-center text-red-500 dark:text-red-400">
                          {state.message}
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
        ) : state.status === 'error' ? (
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
