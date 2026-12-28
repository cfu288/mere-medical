/* eslint-disable react/jsx-no-useless-fragment */
import React, {
  PropsWithChildren,
  useContext,
  useEffect,
  useState,
} from 'react';
import { RxDatabase } from 'rxdb';
import { Transition } from '@headlessui/react';
import { useNotificationDispatch } from './NotificationProvider';
import { useLocalConfig } from './LocalConfigProvider';
import { DatabaseCollections } from './DatabaseCollections';
import {
  getOpenErrorMessage,
  openFailedState,
  openingState,
  type StartupState,
} from './startupState';
import { StartupScreen, UpdateProgress } from './StartupScreens';
import {
  copyBackupInto,
  readBackup,
  type BackupRecords,
} from '../../storage/backup';
import { collectionSpecs } from '../../storage/collections';
import { announceCurrentTab } from '../../storage/oldTabs';
import {
  closeDatabase,
  damagedRecordCount,
  deleteOpenDatabase,
  openDemoDatabase,
} from '../../storage/database';
import {
  switchToDatabase,
  createReplacementDatabase,
  openAppDatabase,
  readEncryptionMode,
} from '../../storage/openDatabase';
import {
  getRxDb13DatabaseStatus,
  hasUnprotectedCopy,
  type RxDb13DatabaseStatus,
} from '../../storage/recovery';
import type {
  DatabaseCredentials,
  EncryptionMode,
} from '../../storage/storageState';
import {
  acquireSharedTabLock,
  listenForReload,
  withExclusiveTabLock,
} from '../../storage/tabLock';

listenForReload();
announceCurrentTab();

export const RxDbContext = React.createContext<
  RxDatabase<DatabaseCollections> | undefined
>(undefined);

type RxDbProviderProps = PropsWithChildren<unknown>;

/**
 * Pause sync before calling; closes `db` on success, so reload the page
 * afterwards.
 */
export async function handleJSONDataImport(
  jsonString: string,
  db: RxDatabase<DatabaseCollections>,
): Promise<string> {
  try {
    const backup = await readBackup(JSON.parse(jsonString), collectionSpecs);
    const importedCount = await replaceRecordsWithNewDatabase(db, backup);
    return `${importedCount} documents were successfully imported`;
  } catch (e) {
    console.error(e);
    throw Error(
      'There was an error importing your data: ' + (e as Error).message,
    );
  }
}

function replaceRecordsWithNewDatabase(
  currentDb: RxDatabase<DatabaseCollections>,
  backup: BackupRecords,
): Promise<number> {
  return withExclusiveTabLock(async () => {
    const newDb = await createReplacementDatabase(currentDb);
    let importedCount: number;
    try {
      importedCount = await copyBackupInto(newDb, backup);
      await switchToDatabase(newDb);
    } catch (e) {
      await deleteOpenDatabase(newDb).catch(console.error);
      throw e;
    }
    await closeDatabase(newDb);
    await closeDatabase(currentDb);
    return importedCount;
  });
}

async function loadDemoData(db: RxDatabase<DatabaseCollections>) {
  const data = await fetch('/assets/demo.json');
  const json = await data.json();
  await copyBackupInto(db, await readBackup(json, collectionSpecs));
}

function getRecordWarnings(
  damagedCount: number,
  unprotectedCopy: boolean,
  rxDb13Database: RxDb13DatabaseStatus | undefined,
): string[] {
  const warnings = [];
  if (damagedCount > 0) {
    warnings.push(
      `${damagedCount} records could not be read. Sync your connections to fetch them again.`,
    );
  }
  if (unprotectedCopy) {
    warnings.push(
      'Password protection is on, but Mere could not delete the old copy of your records that has no password. Close every Mere tab, then open Mere again to delete it.',
    );
  }
  if (rxDb13Database?.unprotected) {
    warnings.push(
      'An older copy of your records on this device is not protected by your password. See "Records from before the update" in Settings.',
    );
  } else if (rxDb13Database?.uncopiedMode) {
    warnings.push(
      'An older version of Mere saved records on this device that are not shown here. See "Records from before the update" in Settings.',
    );
  }
  return warnings;
}

const isEncryptionChangeError = (error: unknown) =>
  ['SwitchUndoneError', 'EncryptionModeChangedError'].includes(
    (error as Error)?.name,
  );

export function RxDbProvider(props: RxDbProviderProps) {
  const initialState: StartupState =
    IS_DEMO === 'enabled'
      ? openingState('plain')
      : { status: 'checking-encryption' };
  const [state, setState] = useState(initialState);
  const notifyDispatch = useNotificationDispatch();
  const [password, setPassword] = useState<string>('');
  const { use_encrypted_database: wasEncryptedBeforeUpdate } = useLocalConfig();

  const openUserDatabase = async (credentials: DatabaseCredentials) => {
    let db: RxDatabase<DatabaseCollections>;
    try {
      db = await openAppDatabase(credentials, (step) =>
        setState((current) =>
          current.status === 'opening' ? { ...current, step } : current,
        ),
      );
    } catch (error) {
      console.error(error);
      if (isEncryptionChangeError(error)) {
        window.location.reload();
      } else {
        setState(openFailedState(error, credentials.mode));
      }
      return;
    }
    setPassword('');
    setState({ status: 'ready', db });
    await showRecordWarnings(db);
  };

  const showRecordWarnings = async (db: RxDatabase<DatabaseCollections>) => {
    const rxDb13Database = await getRxDb13DatabaseStatus().catch((error) => {
      console.error(error);
      return undefined;
    });
    const unprotectedCopy = await hasUnprotectedCopy(db).catch((error) => {
      console.error(error);
      return false;
    });
    const warnings = getRecordWarnings(
      damagedRecordCount(db),
      unprotectedCopy,
      rxDb13Database,
    );
    if (!warnings.length) {
      return;
    }
    notifyDispatch({
      type: 'set_notification',
      message: warnings.join(' '),
      variant: 'error',
    });
  };

  const submitPassword = () => {
    if (state.status === 'opening') {
      return;
    }
    setState(openingState('encrypted'));
    openUserDatabase({ mode: 'encrypted', password });
  };

  const openDemo = async () => {
    let db: RxDatabase<DatabaseCollections>;
    try {
      db = await openDemoDatabase();
    } catch (error) {
      console.error(error);
      setState(openFailedState(error, 'plain'));
      return;
    }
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
    setState({ status: 'ready', db });
  };

  const openOrAskForPassword = async () => {
    let mode: EncryptionMode;
    try {
      await acquireSharedTabLock();
      mode = await readEncryptionMode(wasEncryptedBeforeUpdate);
    } catch (error) {
      console.error(error);
      setState({
        status: 'failed',
        message: getOpenErrorMessage(error, 'plain'),
      });
      return;
    }
    if (mode === 'encrypted') {
      setState({ status: 'locked' });
      return;
    }
    setState(openingState(mode));
    await openUserDatabase({ mode });
  };

  useEffect(() => {
    if (IS_DEMO === 'enabled') {
      openDemo();
    } else if (window.isSecureContext === false) {
      setState({
        status: 'failed',
        message:
          'Mere needs a secure address (https://, or localhost) to store your records. Open it over HTTPS.',
      });
    } else {
      openOrAskForPassword();
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps -- Open the database only once per page load; listing the functions would run it again on every render.
  }, []);

  return (
    <>
      {state.status === 'opening' && <UpdateProgress step={state.step} />}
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
        <StartupScreen
          state={state}
          password={password}
          onPasswordChange={(newPassword) => {
            setPassword(newPassword);
            setState((current) =>
              current.status === 'locked' ? { status: 'locked' } : current,
            );
          }}
          onSubmitPassword={submitPassword}
        />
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
