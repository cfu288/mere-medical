/* eslint-disable @typescript-eslint/no-explicit-any */
import { installFakeBrowserStorage } from '../test-utils/fakeBrowserStorage';
import {
  rxDb13EncryptedFile,
  rxDb13PlainCollection,
} from '../test-utils/rxDb13StorageFixtures';
import { saveStorageState } from '../test-utils/storageState';
import { copyInto } from './copyInto';
import { deleteIdb, idbExists } from './idb';
import {
  deleteRxDb13Plain,
  RXDB13_DEXIE_INTERNAL_IDB,
  rxDb13DexieIdb,
  rxDb13LokiFileExists,
  rxDb13PlainDatabases,
} from './rxDb13/names';
import { RxDb13PasswordError } from './rxDb13/reader';
import { oldTabsMayBeOpen, waitForNoOldTabs } from './oldTabs';
import {
  deleteRxDb13Records,
  getRxDb13DatabaseStatus,
  startEmpty,
  hasUnprotectedCopy,
} from './recovery';
import {
  closeDatabase,
  damagedRecordCount,
  deleteOpenDatabase,
  ENCRYPTED_DATABASE_NAME,
  flushDatabase,
} from './database';
import {
  EncryptionModeChangedError,
  UpdateFailedError,
  type OpeningStep,
} from './rxDb13/copyRxDb13Records';
import {
  switchToDatabase,
  createReplacementDatabase,
  createOtherModeDatabase,
  finishSwitch,
  SwitchUndoneError,
  openAppDatabase,
  readEncryptionMode,
} from './openDatabase';
import {
  DamagedDatabaseError,
  RowStore,
  rowStoreIdbName,
  WrongPasswordError,
} from './rowStore';
import {
  readStorageState,
  UnknownStorageStateError,
  type DatabaseCredentials,
} from './storageState';

jest.mock('./collections', () => {
  const databaseCollections = {
    user_documents: {
      schema: {
        version: 1,
        primaryKey: 'id',
        type: 'object',
        properties: {
          id: { type: 'string', maxLength: 100 },
          name: { type: 'string' },
        },
        required: ['id'],
      },
      migrationStrategies: {
        1: (doc: any) => ({ ...doc, name: `${doc.name} (migrated)` }),
      },
    },
  };
  return { databaseCollections, collectionSpecs: databaseCollections };
});
jest.mock('./copyInto', () => {
  const actual = jest.requireActual('./copyInto');
  return { ...actual, copyInto: jest.fn(actual.copyInto) };
});
jest.mock('./database', () => {
  const actual = jest.requireActual('./database');
  return {
    ...actual,
    damagedRecordCount: jest.fn(actual.damagedRecordCount),
    flushDatabase: jest.fn(actual.flushDatabase),
  };
});
jest.mock('./oldTabs', () => ({
  ...jest.requireActual('./oldTabs'),
  waitForNoOldTabs: jest.fn().mockResolvedValue(undefined),
  oldTabsMayBeOpen: jest.fn(async () => false),
}));

let open: any[] = [];
const credentials = (password?: string): DatabaseCredentials =>
  password === undefined ? { mode: 'plain' } : { mode: 'encrypted', password };
async function start(password?: string) {
  const db = await openAppDatabase(credentials(password));
  open.push(db);
  return db as any;
}
async function close(db: any) {
  await closeDatabase(db);
  open = open.filter((other) => other !== db);
}
const names = async (db: any) =>
  (await db.user_documents.find().exec()).map((doc: any) => doc.name).sort();

describe('opening the app database', () => {
  beforeEach(() => {
    installFakeBrowserStorage();
    jest.spyOn(console, 'debug').mockImplementation(() => undefined);
    jest
      .mocked(copyInto)
      .mockImplementation(jest.requireActual('./copyInto').copyInto);
    jest
      .mocked(damagedRecordCount)
      .mockImplementation(jest.requireActual('./database').damagedRecordCount);
    jest
      .mocked(flushDatabase)
      .mockImplementation(jest.requireActual('./database').flushDatabase);
  });

  afterEach(async () => {
    for (const db of [...open]) {
      await close(db).catch(() => undefined);
    }
    jest.restoreAllMocks();
  });

  it('when a user turns off encryption after upgrading an encrypted database, then no previous-release data remains', async () => {
    await rxDb13EncryptedFile('correct horse', {
      'user_documents-0': [{ id: 'a', name: 'Ada' }],
    });
    const encrypted = await start('correct horse');
    const plain: any = await createOtherModeDatabase({ mode: 'plain' });
    await plain.user_documents.insert({ id: 'a', name: 'Ada (migrated)' });
    await switchToDatabase(plain);
    await close(encrypted);
    await plain.close();
    await close(await start());

    expect(await getRxDb13DatabaseStatus()).toBeUndefined();
  });

  it('if no database exists on a new install, then an empty plain database starts in the ready phase', async () => {
    const db = await start();

    expect(await names(db)).toEqual([]);
    expect(await readStorageState()).toMatchObject({
      mode: 'plain',
      phase: 'ready',
    });
  });

  it('if the saved storage state is unknown, then an error is thrown and existing records are kept', async () => {
    const db = await start();
    await db.user_documents.insert({ id: 'a', name: 'Ada' });
    await close(db);
    await saveStorageState({
      mode: 'plain',
      slot: 0,
      phase: 'from the future',
    });

    await expect(start()).rejects.toBeInstanceOf(UnknownStorageStateError);

    await saveStorageState({ mode: 'plain', slot: 0, phase: 'ready' });
    expect(await names(await start())).toEqual(['Ada']);
  });

  it('if a durable storage state exists, then the durable mode is returned instead of the previous setting', async () => {
    expect(await readEncryptionMode(true)).toBe('encrypted');
    await saveStorageState({
      mode: 'plain',
      slot: 0,
      phase: 'ready',
    });
    expect(await readEncryptionMode(true)).toBe('plain');
  });

  it('if the old setting says no password but only password-protected RxDB 13 records exist, then Mere asks for the password', async () => {
    await rxDb13EncryptedFile('pw', {
      'user_documents-0': [{ id: 'a', name: 'Ada' }],
    });

    expect(await readEncryptionMode(false)).toBe('encrypted');
  });

  it('if the old setting says no password and both kinds of RxDB 13 records exist, then the setting decides and the mode is plain', async () => {
    await rxDb13EncryptedFile('pw', {
      'user_documents-0': [{ id: 'a', name: 'old' }],
    });
    await rxDb13PlainCollection('user_documents', 0, [
      { id: 'a', name: 'Ada' },
    ]);

    expect(await readEncryptionMode(false)).toBe('plain');
  });

  describe('with unencrypted data from before the upgrade', () => {
    beforeEach(() =>
      rxDb13PlainCollection('user_documents', 0, [{ id: 'a', name: 'Ada' }]),
    );

    it('if unencrypted previous-release data exists, then the data is migrated once and deleted on the next start', async () => {
      const old = rxDb13DexieIdb('user_documents', 0);
      const db = await start();
      expect(await names(db)).toEqual(['Ada (migrated)']);
      expect(await idbExists(old)).toBe(true);
      await (
        await db.user_documents.findOne('a').exec()
      ).incrementalPatch({ name: 'Ada L.' });
      await close(db);

      expect(await names(await start())).toEqual(['Ada L.']);
      expect(await idbExists(old)).toBe(false);
    });

    it('if a previous copy was interrupted, then the next start replaces the partial copy and becomes ready', async () => {
      const first = await start();
      await first.user_documents.insert({ id: 'stray', name: 'half copied' });
      await close(first);
      await saveStorageState({
        mode: 'plain',
        slot: 0,
        phase: 'copying',
        attempts: 1,
      });

      expect(await names(await start())).toEqual(['Ada (migrated)']);
      expect(await readStorageState()).toMatchObject({
        phase: 'ready',
      });
    });

    it('if copying fails twice, then an UpdateFailedError is thrown and the RxDB 13 database is kept', async () => {
      jest.mocked(copyInto).mockRejectedValue(new Error('disk is full'));

      await expect(start()).rejects.toThrow('disk is full');
      await expect(start()).rejects.toBeInstanceOf(UpdateFailedError);
      await expect(start()).rejects.toBeInstanceOf(UpdateFailedError);

      expect(await idbExists(rxDb13DexieIdb('user_documents', 0))).toBe(true);
    });

    it('if an RxDB 13 collection cannot be opened, then an UpdateFailedError is thrown and the user can start empty', async () => {
      const unreadable = rxDb13DexieIdb('user_documents', 0);
      const realOpen = indexedDB.open.bind(indexedDB);
      jest.spyOn(indexedDB, 'open').mockImplementation((name, version) => {
        if (name === unreadable) {
          throw new Error('cannot open');
        }
        return realOpen(name, version);
      });
      jest.spyOn(console, 'error').mockImplementation(() => undefined);

      await expect(start()).rejects.toBeInstanceOf(UpdateFailedError);
      await startEmpty('plain');

      expect(await names(await start())).toEqual([]);
      expect(await getRxDb13DatabaseStatus()).toMatchObject({
        mode: 'plain',
        isCopied: false,
      });
      jest.mocked(indexedDB.open).mockRestore();
    });

    it('when a user chooses to start with no records after a failed copy, then Mere opens empty and the RxDB 13 database is kept', async () => {
      jest.mocked(copyInto).mockRejectedValueOnce(new Error('disk is full'));
      await expect(start()).rejects.toThrow('disk is full');

      await startEmpty('plain');

      expect(await names(await start())).toEqual([]);
      expect(await idbExists(rxDb13DexieIdb('user_documents', 0))).toBe(true);
    });

    it('if the previous release writes during copying, then copying is cancelled and retried on the next start', async () => {
      const onProgress = ({ name }: OpeningStep) => {
        if (name === 'copying') {
          void rxDb13PlainCollection('user_documents', 0, [
            { id: 'b', name: 'Bob' },
          ]);
        }
      };

      await expect(
        openAppDatabase({ mode: 'plain' }, onProgress),
      ).rejects.toMatchObject({ name: 'OldTabChangedRecordsError' });
      expect(await readStorageState()).toMatchObject({
        phase: 'copying',
        attempts: 0,
      });

      expect(await names(await start())).toEqual([
        'Ada (migrated)',
        'Bob (migrated)',
      ]);
    });
  });

  it('when RxDB 13 records are copied, then the storage state contains no record IDs', async () => {
    await rxDb13PlainCollection('user_documents', 0, [
      { id: 'patient-123', name: 'Ada', _meta: { lwt: 1 } },
    ]);

    await start();

    expect(JSON.stringify(await readStorageState())).not.toContain(
      'patient-123',
    );
  });

  it('if startEmpty is called when no recovery is pending, then existing records are kept', async () => {
    const db = await start();
    await db.user_documents.insert({ id: 'a', name: 'Ada' });
    await close(db);

    await startEmpty('plain');

    expect(await names(await start())).toEqual(['Ada']);
  });

  it('if the previous release switches to plain during an unfinished copy, then the next start migrates plain data', async () => {
    await rxDb13PlainCollection('user_documents', 0, [
      { id: 'a', name: 'Ada' },
    ]);
    await saveStorageState({
      mode: 'encrypted',
      slot: 0,
      phase: 'copying',
      attempts: 1,
    });

    await expect(start('pw')).rejects.toBeInstanceOf(
      EncryptionModeChangedError,
    );

    expect(await readEncryptionMode(true)).toBe('plain');
    expect(await names(await start())).toEqual(['Ada (migrated)']);
  });

  it('if the previous release switches to encrypted during a copy, then no partial plain database remains', async () => {
    await saveStorageState({
      mode: 'plain',
      slot: 0,
      phase: 'ready',
    });
    const partial = await start();
    await partial.user_documents.insert({ id: 'a', name: 'Ada' });
    await close(partial);
    await saveStorageState({
      mode: 'plain',
      slot: 0,
      phase: 'copying',
      attempts: 1,
    });
    await rxDb13EncryptedFile('pw', {
      'user_documents-0': [{ id: 'a', name: 'Ada' }],
    });

    await expect(start()).rejects.toBeInstanceOf(EncryptionModeChangedError);
    expect(await names(await start('pw'))).toEqual(['Ada (migrated)']);

    const left = (await indexedDB.databases()).map((database) => database.name);
    expect(left.filter((name) => name?.startsWith('rxdb-dexie-'))).toEqual([]);
  });

  it('if the previous release turns on a password while the app waits on the first attempt, then EncryptionModeChangedError is thrown and the next start uses the encrypted data', async () => {
    await rxDb13PlainCollection('user_documents', 0, [
      { id: 'a', name: 'Ada' },
    ]);
    jest.mocked(waitForNoOldTabs).mockImplementationOnce(async () => {
      await rxDb13EncryptedFile('pw', {
        'user_documents-0': [{ id: 'a', name: 'Ada' }],
      });
      await deleteRxDb13Plain();
    });

    await expect(start()).rejects.toBeInstanceOf(EncryptionModeChangedError);

    expect(await readEncryptionMode(false)).toBe('encrypted');
    expect(await names(await start('pw'))).toEqual(['Ada (migrated)']);
  });

  it('if the previous setting says encrypted but only plain RxDB 13 records exist, then readEncryptionMode returns plain', async () => {
    await rxDb13PlainCollection('user_documents', 0, [
      { id: 'a', name: 'Ada' },
    ]);

    expect(await readEncryptionMode(true)).toBe('plain');
  });

  it('when a user deletes one of two RxDB 13 copies, then the other copy remains', async () => {
    await rxDb13PlainCollection('user_documents', 0, [
      { id: 'x', name: 'Leftover' },
    ]);
    await rxDb13EncryptedFile('pw', {
      'user_documents-0': [{ id: 'a', name: 'Ada' }],
    });
    await saveStorageState({ mode: 'encrypted', slot: 0, phase: 'ready' });
    expect(await getRxDb13DatabaseStatus()).toMatchObject({
      mode: 'encrypted',
      isCopied: false,
    });

    await deleteRxDb13Records('encrypted');

    expect(await getRxDb13DatabaseStatus()).toMatchObject({
      mode: 'plain',
      isCopied: false,
    });
  });

  it('if both RxDB 13 databases exist and the encrypted one was copied before, then getRxDb13DatabaseStatus offers encrypted mode', async () => {
    await rxDb13PlainCollection('user_documents', 0, [
      { id: 'x', name: 'Leftover' },
    ]);
    await rxDb13EncryptedFile('pw', {
      'user_documents-0': [{ id: 'a', name: 'Ada' }],
    });
    await saveStorageState({
      mode: 'encrypted',
      slot: 0,
      phase: 'ready',
      rxDb13Database: {
        mode: 'encrypted',
        fingerprint: { file: 'before the rollback' },
      },
    });

    expect(await getRxDb13DatabaseStatus()).toMatchObject({
      mode: 'encrypted',
      isCopied: false,
    });
  });

  it('if the previous release saves records after Mere started empty, then getRxDb13DatabaseStatus offers plain mode', async () => {
    await close(await start());
    await rxDb13PlainCollection('user_documents', 0, [
      { id: 'r', name: 'Rollback' },
    ]);

    expect(await getRxDb13DatabaseStatus()).toMatchObject({
      mode: 'plain',
      isCopied: false,
    });
  });

  describe('the copy from before the upgrade, later on', () => {
    const old = rxDb13DexieIdb('user_documents', 0);

    beforeEach(() =>
      rxDb13PlainCollection('user_documents', 0, [{ id: 'a', name: 'Ada' }]),
    );
    afterEach(() => {
      jest.restoreAllMocks();
      jest.mocked(oldTabsMayBeOpen).mockResolvedValue(false);
    });

    it('if the previous release writes to the RxDB 13 database after migration, then the RxDB 13 database is kept', async () => {
      await close(await start());
      await rxDb13PlainCollection('user_documents', 0, [
        { id: 'b', name: 'only here' },
      ]);

      await close(await start());

      expect(await idbExists(old)).toBe(true);
    });

    it('if the copied database has damaged records, then the RxDB 13 database is kept', async () => {
      await close(await start());
      jest.mocked(damagedRecordCount).mockReturnValueOnce(1);

      await close(await start());

      expect(await idbExists(old)).toBe(true);
    });

    it('if the RxDB 13 database cannot be read, then it is kept', async () => {
      await saveStorageState({
        mode: 'plain',
        slot: 0,
        phase: 'ready',
        rxDb13Database: {
          mode: 'plain',
          fingerprint: { [old]: 'unreadable' },
        },
      });
      const db = await start();
      await db.user_documents.insert({ id: 'a', name: 'Ada' });
      await close(db);
      const realOpen = indexedDB.open.bind(indexedDB);
      jest.spyOn(indexedDB, 'open').mockImplementation((name, version) => {
        if (name === old) {
          throw new Error('cannot open');
        }
        return realOpen(name, version);
      });
      jest.spyOn(console, 'error').mockImplementation(() => undefined);

      await close(await start());

      jest.mocked(indexedDB.open).mockRestore();
      expect(await idbExists(old)).toBe(true);
    });

    it('if all migrated records are deleted, then the RxDB 13 database is kept', async () => {
      const db = await start();
      await db.user_documents.find().remove();
      await close(db);

      await close(await start());

      expect(await idbExists(old)).toBe(true);
    });
  });

  describe('with encrypted data from before the upgrade', () => {
    beforeEach(() =>
      rxDb13EncryptedFile('correct horse', {
        'user_documents-0': [{ id: 'a', name: 'Ada' }],
      }),
    );

    it('if an encrypted previous-release database is opened with a wrong password, then no new database is created', async () => {
      await expect(start('wrong')).rejects.toBeInstanceOf(RxDb13PasswordError);

      expect(await readStorageState()).toBeUndefined();
      expect(await idbExists(rowStoreIdbName(ENCRYPTED_DATABASE_NAME))).toBe(
        false,
      );
    });

    it('if an encrypted previous-release database is migrated, then only the same password opens the new rows', async () => {
      const db = await start('correct horse');
      expect(await names(db)).toEqual(['Ada (migrated)']);
      await close(db);

      await expect(start('wrong')).rejects.toBeInstanceOf(WrongPasswordError);
      expect(await names(await start('correct horse'))).toEqual([
        'Ada (migrated)',
      ]);
    });

    it('if an encrypted previous-release database is migrated, then the old file is deleted on the next start', async () => {
      await close(await start('correct horse'));
      expect(await rxDb13LokiFileExists()).toBe(true);

      expect(await names(await start('correct horse'))).toEqual([
        'Ada (migrated)',
      ]);
      expect(await rxDb13LokiFileExists()).toBe(false);
    });
  });

  describe('replacing the records with a backup', () => {
    async function replaceWith(
      current: any,
      docs: { id: string; name: string }[],
    ) {
      const replacement: any = await createReplacementDatabase(current);
      await replacement.user_documents.bulkInsert(docs);
      await switchToDatabase(replacement);
      await close(current);
      await replacement.close();
    }

    it.each([undefined, 'pw'])(
      'when a user imports a backup with password %s, then the next start uses the backup and deletes old records',
      async (password) => {
        const db = await start(password);
        await db.user_documents.insert({
          id: 'old',
          name: 'before the import',
        });

        await replaceWith(db, [{ id: 'new', name: 'from the backup' }]);

        expect(await names(await start(password))).toEqual(['from the backup']);
        expect(await readStorageState()).toMatchObject({ slot: 1 });
        const [plain0, rows0] = await Promise.all([
          idbExists('rxdb-dexie-mere_db_v2--0--_rxdb_internal'),
          idbExists(rowStoreIdbName(ENCRYPTED_DATABASE_NAME)),
        ]);
        expect(plain0 || rows0).toBe(false);
      },
    );

    it('if a committed backup loses records before restart, then an error is thrown and old records are kept', async () => {
      const db = await start();
      await db.user_documents.insert({ id: 'old', name: 'before the import' });
      const replacement: any = await createReplacementDatabase(db);
      await replacement.user_documents.insert({ id: 'new', name: 'backup' });
      await switchToDatabase(replacement);
      await replacement.user_documents.find().remove();
      await close(db);
      await replacement.close();

      await expect(start()).rejects.toBeInstanceOf(SwitchUndoneError);

      expect(await names(await start())).toEqual(['before the import']);
    });

    it('if a replacement was already committed, then a second replacement on the same instance is rejected', async () => {
      const db = await start();
      const replacement: any = await createReplacementDatabase(db);
      await replacement.user_documents.insert({ id: 'new', name: 'import' });
      await switchToDatabase(replacement);
      await replacement.close();

      await expect(createReplacementDatabase(db)).rejects.toThrow(
        /just replaced/,
      );

      await close(db);
      expect(await names(await start())).toEqual(['import']);
    });

    it('when multiple backups are imported, then the database alternates between slots 1 and 0', async () => {
      let db = await start();
      await replaceWith(db, [{ id: 'a', name: 'first import' }]);
      db = await start();
      await replaceWith(db, [{ id: 'b', name: 'second import' }]);

      expect(await names(await start())).toEqual(['second import']);
      expect(await readStorageState()).toMatchObject({ slot: 0 });
    });
  });

  describe('changing the mode', () => {
    async function changeToEncrypted({ loseRecords = false } = {}) {
      const plain = await start();
      await plain.user_documents.insert({ id: 'a', name: 'Ada' });
      const target: any = await createOtherModeDatabase({
        mode: 'encrypted',
        password: 'pw',
      });
      await target.user_documents.insert({ id: 'a', name: 'Ada' });
      await switchToDatabase(target);
      if (loseRecords) {
        await target.user_documents.find().remove();
      }
      await close(plain);
      await target.close();
    }

    it('if a mode change completes, then the next start becomes ready and deletes the previous database', async () => {
      await changeToEncrypted();
      expect(await readStorageState()).toMatchObject({
        mode: 'encrypted',
        phase: 'unconfirmed',
        expectedCounts: { user_documents: 1 },
      });

      expect(await names(await start('pw'))).toEqual(['Ada']);
      expect(await readStorageState()).toMatchObject({
        mode: 'encrypted',
        slot: 0,
        phase: 'ready',
      });
      expect(await idbExists('rxdb-dexie-mere_db_v2--0--_rxdb_internal')).toBe(
        false,
      );
    });

    it('if the new database loses records during a mode change, then the app reverts to the previous mode', async () => {
      await changeToEncrypted({ loseRecords: true });

      await expect(start('pw')).rejects.toBeInstanceOf(SwitchUndoneError);

      expect(await readEncryptionMode(true)).toBe('plain');
      expect(await names(await start())).toEqual(['Ada']);
      expect(await idbExists(rowStoreIdbName(ENCRYPTED_DATABASE_NAME))).toBe(
        false,
      );
    });

    it('if the new database cannot be opened after a mode change, then the app reverts to the previous mode', async () => {
      await changeToEncrypted();
      jest.spyOn(console, 'error').mockImplementation(() => undefined);
      jest
        .spyOn(RowStore, 'open')
        .mockRejectedValueOnce(new DamagedDatabaseError(1));

      await expect(start('pw')).rejects.toBeInstanceOf(SwitchUndoneError);

      expect(await names(await start())).toEqual(['Ada']);
    });

    it('when finishSwitch completes encryption, then all plain IndexedDB databases are deleted', async () => {
      await rxDb13PlainCollection('user_documents', 0, [
        { id: 'a', name: 'Ada' },
      ]);
      const plain = await start();
      const target: any = await createOtherModeDatabase({
        mode: 'encrypted',
        password: 'pw',
      });
      await target.user_documents.insert({ id: 'a', name: 'Ada (migrated)' });
      await close(plain);
      await switchToDatabase(target);
      await target.close();

      await finishSwitch({ mode: 'encrypted', password: 'pw' });

      const left = (await indexedDB.databases()).map(
        (database) => database.name,
      );
      expect(left.filter((name) => name?.startsWith('rxdb-dexie-'))).toEqual(
        [],
      );
      expect(await names(await start('pw'))).toEqual(['Ada (migrated)']);
    });

    it('if another tab reverted the mode, then opening with the stale mode throws EncryptionModeChangedError', async () => {
      await changeToEncrypted({ loseRecords: true });
      await expect(start('pw')).rejects.toBeInstanceOf(SwitchUndoneError);

      await expect(start('pw')).rejects.toBeInstanceOf(
        EncryptionModeChangedError,
      );

      expect(await names(await start())).toEqual(['Ada']);
    });

    describe('with unencrypted data from before the upgrade still on the device', () => {
      async function encryptAfterUpgrade() {
        const plain = await start();
        const target: any = await createOtherModeDatabase({
          mode: 'encrypted',
          password: 'pw',
        });
        await target.user_documents.insert({ id: 'a', name: 'Ada (migrated)' });
        await switchToDatabase(target);
        await close(plain);
        await target.close();
      }

      it('if a previous-release tab may be open after encryption, then the RxDB 13 database is kept until that tab closes', async () => {
        await rxDb13PlainCollection('user_documents', 0, [
          { id: 'a', name: 'Ada' },
        ]);
        await encryptAfterUpgrade();
        jest.mocked(oldTabsMayBeOpen).mockResolvedValueOnce(true);

        const db = await start('pw');
        expect(await idbExists(rxDb13DexieIdb('user_documents', 0))).toBe(true);
        await close(db);

        await start('pw');
        expect(await idbExists(rxDb13DexieIdb('user_documents', 0))).toBe(
          false,
        );
      });

      it('if the previous release edits a record after encryption, then the RxDB 13 database is kept', async () => {
        await rxDb13PlainCollection('user_documents', 0, [
          { id: 'a', name: 'Ada', _meta: { lwt: 1 } },
        ]);
        await encryptAfterUpgrade();
        await rxDb13PlainCollection('user_documents', 0, [
          { id: 'a', name: 'Ada, edited during a rollback', _meta: { lwt: 2 } },
        ]);

        await start('pw');

        expect(await idbExists(rxDb13DexieIdb('user_documents', 0))).toBe(true);
      });

      it('if deleting the RxDB 13 database is interrupted, then a later start finishes the deletion', async () => {
        await rxDb13PlainCollection('user_documents', 0, [
          { id: 'a', name: 'Ada' },
        ]);
        await encryptAfterUpgrade();
        const realDelete = indexedDB.deleteDatabase.bind(indexedDB);
        const spy = jest
          .spyOn(indexedDB, 'deleteDatabase')
          .mockImplementation((name) => {
            if (name.endsWith('mere_db--0--_rxdb_internal')) {
              throw new Error('stopped');
            }
            return realDelete(name);
          });
        jest.spyOn(console, 'error').mockImplementation(() => undefined);
        await close(await start('pw'));
        spy.mockRestore();

        await start('pw');

        expect(await rxDb13PlainDatabases()).toEqual([]);
      });

      it('if only part of the RxDB 13 database remains after encryption, then getRxDb13DatabaseStatus reports the database', async () => {
        await rxDb13PlainCollection('user_documents', 0, [
          { id: 'a', name: 'Ada' },
        ]);
        await encryptAfterUpgrade();
        await deleteIdb(RXDB13_DEXIE_INTERNAL_IDB);
        await saveStorageState({
          mode: 'encrypted',
          slot: 0,
          phase: 'ready',
        });

        expect(await getRxDb13DatabaseStatus()).toMatchObject({
          unprotected: true,
        });
      });

      it('if only empty RxDB 13 databases remain after encryption, then getRxDb13DatabaseStatus ignores them', async () => {
        await rxDb13PlainCollection('user_documents', 0, []);
        await saveStorageState({
          mode: 'encrypted',
          slot: 0,
          phase: 'ready',
        });

        expect(await getRxDb13DatabaseStatus()).toBeUndefined();
      });

      it('if the RxDB 13 database was never migrated, then encryption keeps the database as unprotected', async () => {
        await rxDb13PlainCollection('user_documents', 0, [
          { id: 'a', name: 'Ada' },
        ]);
        await saveStorageState({
          mode: 'plain',
          slot: 0,
          phase: 'ready',
        });
        const plain = await start();
        expect(await getRxDb13DatabaseStatus()).toMatchObject({
          unprotected: false,
        });
        const target: any = await createOtherModeDatabase({
          mode: 'encrypted',
          password: 'pw',
        });
        await switchToDatabase(target);
        await close(plain);
        await target.close();

        await start('pw');

        expect(await idbExists(rxDb13DexieIdb('user_documents', 0))).toBe(true);
        expect(await getRxDb13DatabaseStatus()).toMatchObject({
          unprotected: true,
        });
      });
    });

    it('if deleting the previous database fails, then the next start opens the new database and deletes the previous one once deletion works', async () => {
      await changeToEncrypted();
      const realDelete = indexedDB.deleteDatabase.bind(indexedDB);
      jest.spyOn(indexedDB, 'deleteDatabase').mockImplementation(() => {
        throw new Error('stopped');
      });
      await expect(start('pw')).rejects.toThrow('stopped');

      expect(await readStorageState()).toMatchObject({
        mode: 'encrypted',
        phase: 'ready',
      });
      jest.spyOn(console, 'error').mockImplementation(() => undefined);
      const db = await start('pw');
      expect(await names(db)).toEqual(['Ada']);
      expect(await hasUnprotectedCopy(db)).toBe(true);
      await close(db);

      jest.mocked(indexedDB.deleteDatabase).mockImplementation(realDelete);
      expect(await hasUnprotectedCopy(await start('pw'))).toBe(false);
    });

    it('if createOtherModeDatabase is given the mode in use, then it throws and the records stay', async () => {
      const db = await start();
      await db.user_documents.insert({ id: 'a', name: 'Ada' });

      await expect(createOtherModeDatabase({ mode: 'plain' })).rejects.toThrow(
        /in use/,
      );

      expect(await names(db)).toEqual(['Ada']);
    });

    it('if writing the new database to disk fails, then switchToDatabase throws and Mere keeps using the old database', async () => {
      const encrypted = await start('pw');
      const target: any = await createOtherModeDatabase({ mode: 'plain' });
      open.push(target);
      jest.mocked(flushDatabase).mockRejectedValueOnce(new Error('disk full'));

      await expect(switchToDatabase(target)).rejects.toThrow('disk full');

      expect(await readStorageState()).toMatchObject({ mode: 'encrypted' });
      await close(encrypted);
    });

    it('if an uncommitted other-mode database exists on start, then that database is deleted', async () => {
      const encrypted = await start('pw');
      await encrypted.user_documents.insert({ id: 'a', name: 'Ada' });
      const leftover: any = await createOtherModeDatabase({ mode: 'plain' });
      await leftover.user_documents.insert({ id: 'a', name: 'Ada' });
      await leftover.close();
      await close(encrypted);

      expect(await names(await start('pw'))).toEqual(['Ada']);
      expect(await idbExists('rxdb-dexie-mere_db_v2--0--_rxdb_internal')).toBe(
        false,
      );
    });

    it('if an interrupted encrypted database exists from an earlier mode change, then creating a new encrypted database starts empty', async () => {
      const plain = await start();
      const leftover: any = await createOtherModeDatabase({
        mode: 'encrypted',
        password: 'old password',
      });
      await leftover.user_documents.insert({ id: 'stale', name: 'partial' });
      await leftover.close();

      const target: any = await createOtherModeDatabase({
        mode: 'encrypted',
        password: 'new password',
      });

      expect(await names(target)).toEqual([]);
      await deleteOpenDatabase(target);
      await close(plain);
    });
  });
});
