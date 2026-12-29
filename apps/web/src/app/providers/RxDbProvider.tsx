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
  isOutOfStorage,
  openFailedState,
  openingState,
  type StartupState,
} from './startupState';
import { StartupScreen, UpdateProgress } from './StartupScreens';
import {
  copyBackupInto,
  NotABackupError,
  readBackup,
  UnknownBackupError,
  type BackupRecords,
} from '../../storage/backup';
import { databaseCollections } from '../../storage/collections';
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
  SwitchUndoneError,
  readEncryptionMode,
} from '../../storage/openDatabase';
import {
  getRxDb13Copies,
  hasUnprotectedCopy,
  type RxDb13Copy,
} from '../../storage/recovery';
import {
  EncryptionModeChangedError,
  type DatabaseCredentials,
  type EncryptionMode,
} from '../../storage/storageState';
import {
  acquireSharedTabLock,
  listenForReload,
  OtherTabsOpenError,
  withExclusiveTabLock,
} from '../../storage/tabLock';

listenForReload();
announceCurrentTab();

export const RxDbContext = React.createContext<
  RxDatabase<DatabaseCollections> | undefined
>(undefined);

type RxDbProviderProps = PropsWithChildren<unknown>;

/**
 * Replaces every record in Mere with the JSON backup. Pause sync before
 * calling; closes `db` on success, so reload the page afterwards.
 */
export async function handleJSONDataImport(
  jsonString: string,
  db: RxDatabase<DatabaseCollections>,
): Promise<string> {
  try {
    const backup = await readBackup(
      JSON.parse(jsonString),
      databaseCollections,
    );
    const importedCount = await replaceRecordsWithNewDatabase(db, backup);
    return `${importedCount} documents were successfully imported`;
  } catch (e) {
    console.error(e);
    throw new Error(getImportErrorMessage(e));
  }
}

function getImportErrorMessage(error: unknown): string {
  if (error instanceof NotABackupError) {
    return 'There was an error importing your data: this file is not a Mere backup, or it has no records. The records already in Mere were not changed.';
  }
  if (error instanceof UnknownBackupError) {
    return 'There was an error importing your data: this backup is from a version of Mere that this one does not recognize. The records already in Mere were not changed.';
  }
  if (error instanceof OtherTabsOpenError) {
    return 'There was an error importing your data: other Mere tabs did not close in time. Close them and try again. The records already in Mere were not changed.';
  }
  if (isOutOfStorage(error)) {
    return 'There was an error importing your data: your device is out of storage space. Free some space and try again. The records already in Mere were not changed.';
  }
  return 'There was an error importing your data: the backup could not be imported. The records already in Mere were not changed.';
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
  await copyBackupInto(db, await readBackup(json, databaseCollections));
}

function getRecordWarnings(
  damagedCount: number,
  unprotectedCopy: boolean,
  rxDb13Copies: RxDb13Copy[],
): string[] {
  const warnings = [];
  if (damagedCount > 0) {
    warnings.push(
      `${damagedCount} ${damagedCount === 1 ? 'record' : 'records'} could not be read. Syncing your connections can bring back records from a provider, though not your profile or settings. After syncing, reload Mere to check how many records still cannot be read.`,
    );
  }
  if (unprotectedCopy) {
    warnings.push(
      'Password protection is on, but Mere could not delete the old copy of your records that has no password. Close every Mere tab, then open Mere again to delete it.',
    );
  }
  if (rxDb13Copies.some((copy) => copy.isUnprotected)) {
    warnings.push(
      'Older records on this device are not protected by your password. See "Records from before the update" in Settings.',
    );
  }
  const hasRecordsNotShown = rxDb13Copies.some(
    (copy) => !copy.isCopied && !copy.isUnprotected,
  );
  if (hasRecordsNotShown) {
    warnings.push(
      'Older records on this device are not shown here. See "Records from before the update" in Settings.',
    );
  }
  return warnings;
}

const isEncryptionChangeError = (error: unknown) =>
  error instanceof SwitchUndoneError ||
  error instanceof EncryptionModeChangedError;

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
    const rxDb13Copies = await getRxDb13Copies().catch((error) => {
      console.error(error);
      return [];
    });
    const unprotectedCopy = await hasUnprotectedCopy(db).catch((error) => {
      console.error(error);
      return false;
    });
    const warnings = getRecordWarnings(
      damagedRecordCount(db),
      unprotectedCopy,
      rxDb13Copies,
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
        message: getOpenErrorMessage(error),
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
