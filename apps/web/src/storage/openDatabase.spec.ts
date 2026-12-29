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
  deleteRxDb13Database,
  RXDB13_DEXIE_INTERNAL_IDB,
  rxDb13DexieIdb,
  rxDb13LokiFileExists,
  rxDb13PlainDatabases,
} from './rxDb13/rxDb13Databases';
import { RxDb13PasswordError } from './rxDb13/reader';
import { oldTabsMayBeOpen, waitForNoOldTabs } from './oldTabs';
import {
  deleteRxDb13Records,
  getRxDb13Copies,
  startEmpty,
  hasPlainDatabaseLeft,
} from './recovery';
import {
  closeDatabase,
  damagedRecordCount,
  deleteOpenDatabase,
  ENCRYPTED_DATABASE_NAME,
  flushDatabase,
} from './database';
import {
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
  EncryptionModeChangedError,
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
  return { databaseCollections };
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

  it('when a user turns off encryption after copying encrypted RxDB 13 records, then no RxDB 13 records remain', async () => {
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

    expect(await getRxDb13Copies()).toEqual([]);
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

  describe('with unencrypted RxDB 13 records', () => {
    beforeEach(() =>
      rxDb13PlainCollection('user_documents', 0, [{ id: 'a', name: 'Ada' }]),
    );

    it('if unencrypted RxDB 13 records exist, then the records are copied once and deleted on the next start', async () => {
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

    it('if copying fails twice, then an UpdateFailedError is thrown and the RxDB 13 records are kept', async () => {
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
      expect(await getRxDb13Copies()).toMatchObject([
        {
          mode: 'plain',
          isCopied: false,
        },
      ]);
      jest.mocked(indexedDB.open).mockRestore();
    });

    it('when a user chooses to start with no records after a failed copy, then Mere opens empty and the RxDB 13 records are kept', async () => {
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

  it('if the previous release switches to plain during an unfinished copy, then the next start copies the plain RxDB 13 records', async () => {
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

  it('if the previous release turns on a password while the app waits on the first attempt, then EncryptionModeChangedError is thrown and the next start copies the encrypted RxDB 13 records', async () => {
    await rxDb13PlainCollection('user_documents', 0, [
      { id: 'a', name: 'Ada' },
    ]);
    jest.mocked(waitForNoOldTabs).mockImplementationOnce(async () => {
      await rxDb13EncryptedFile('pw', {
        'user_documents-0': [{ id: 'a', name: 'Ada' }],
      });
      await deleteRxDb13Database('plain');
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
    expect(await getRxDb13Copies()).toEqual([
      { mode: 'encrypted', isCopied: false, isUnprotected: false },
      { mode: 'plain', isCopied: false, isUnprotected: true },
    ]);

    await deleteRxDb13Records('encrypted');

    expect(await getRxDb13Copies()).toEqual([
      { mode: 'plain', isCopied: false, isUnprotected: true },
    ]);
  });

  it('if an older-version tab removes the password while the new tab shows the password screen, then the next start copies the plain RxDB 13 records instead of starting empty', async () => {
    await rxDb13PlainCollection('user_documents', 0, [
      { id: 'a', name: 'Ada' },
    ]);

    await expect(start('pw')).rejects.toBeInstanceOf(
      EncryptionModeChangedError,
    );

    expect(await readEncryptionMode(true)).toBe('plain');
    expect(await names(await start())).toEqual(['Ada (migrated)']);
  });

  it('if the previous release saves records after Mere started empty, then those plain records are listed as uncopied', async () => {
    await close(await start());
    await rxDb13PlainCollection('user_documents', 0, [
      { id: 'r', name: 'Rollback' },
    ]);

    expect(await getRxDb13Copies()).toMatchObject([
      {
        mode: 'plain',
        isCopied: false,
      },
    ]);
  });

  describe('RxDB 13 records after copying', () => {
    const old = rxDb13DexieIdb('user_documents', 0);

    beforeEach(() =>
      rxDb13PlainCollection('user_documents', 0, [{ id: 'a', name: 'Ada' }]),
    );
    afterEach(() => {
      jest.restoreAllMocks();
      jest.mocked(oldTabsMayBeOpen).mockResolvedValue(false);
    });

    it('if the previous release writes to the RxDB 13 records after copying, then the RxDB 13 records are kept', async () => {
      await close(await start());
      await rxDb13PlainCollection('user_documents', 0, [
        { id: 'b', name: 'only here' },
      ]);

      await close(await start());

      expect(await idbExists(old)).toBe(true);
    });

    it('if the copied database has damaged records, then the RxDB 13 records are kept', async () => {
      await close(await start());
      jest.mocked(damagedRecordCount).mockReturnValueOnce(1);

      await close(await start());

      expect(await idbExists(old)).toBe(true);
    });

    it('if the RxDB 13 records cannot be read, then the RxDB 13 records are kept', async () => {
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

    it('if all copied records are deleted, then the RxDB 13 records are kept', async () => {
      const db = await start();
      await db.user_documents.find().remove();
      await close(db);

      await close(await start());

      expect(await idbExists(old)).toBe(true);
    });
  });

  describe('with encrypted RxDB 13 records', () => {
    beforeEach(() =>
      rxDb13EncryptedFile('correct horse', {
        'user_documents-0': [{ id: 'a', name: 'Ada' }],
      }),
    );

    it('if encrypted RxDB 13 records are opened with a wrong password, then no new database is created', async () => {
      await expect(start('wrong')).rejects.toBeInstanceOf(RxDb13PasswordError);

      expect(await readStorageState()).toBeUndefined();
      expect(await idbExists(rowStoreIdbName(ENCRYPTED_DATABASE_NAME))).toBe(
        false,
      );
    });

    it('if encrypted RxDB 13 records are copied, then only the same password opens the new rows', async () => {
      const db = await start('correct horse');
      expect(await names(db)).toEqual(['Ada (migrated)']);
      await close(db);

      await expect(start('wrong')).rejects.toBeInstanceOf(WrongPasswordError);
      expect(await names(await start('correct horse'))).toEqual([
        'Ada (migrated)',
      ]);
    });

    it('if encrypted RxDB 13 records are copied, then the old file is deleted on the next start', async () => {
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
      await closeDatabase(replacement);
    }

    it.each([
      { label: 'without a password', password: undefined },
      { label: 'with a password', password: 'pw' },
    ])(
      'when a user imports a backup $label, then the next start uses the backup and deletes old records',
      async ({ password }) => {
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
      await closeDatabase(replacement);

      await expect(start()).rejects.toBeInstanceOf(SwitchUndoneError);

      expect(await names(await start())).toEqual(['before the import']);
    });

    it('if a replacement was already committed, then a second replacement on the same instance is rejected', async () => {
      const db = await start();
      const replacement: any = await createReplacementDatabase(db);
      await replacement.user_documents.insert({ id: 'new', name: 'import' });
      await switchToDatabase(replacement);
      await closeDatabase(replacement);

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
      expect(await readStorageState()).toMatchObject({ slot: 1 });
      await replaceWith(db, [{ id: 'b', name: 'second import' }]);

      expect(await names(await start())).toEqual(['second import']);
      expect(await readStorageState()).toMatchObject({ slot: 0 });
    });
  });

  describe('changing the mode', () => {
    async function changeToEncrypted() {
      const plain = await start();
      await plain.user_documents.insert({ id: 'a', name: 'Ada' });
      const target: any = await createOtherModeDatabase({
        mode: 'encrypted',
        password: 'pw',
      });
      await target.user_documents.insert({ id: 'a', name: 'Ada' });
      await switchToDatabase(target);
      await close(plain);
      await closeDatabase(target);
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
      const plain = await start();
      await plain.user_documents.insert({ id: 'a', name: 'Ada' });
      const encrypted: any = await createOtherModeDatabase({
        mode: 'encrypted',
        password: 'pw',
      });
      await encrypted.user_documents.insert({ id: 'a', name: 'Ada' });
      await switchToDatabase(encrypted);
      await encrypted.user_documents.find().remove();
      await close(plain);
      await closeDatabase(encrypted);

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
      await closeDatabase(target);

      await finishSwitch({ mode: 'encrypted', password: 'pw' });

      const left = (await indexedDB.databases()).map(
        (database) => database.name,
      );
      expect(left.filter((name) => name?.startsWith('rxdb-dexie-'))).toEqual(
        [],
      );
      expect(await names(await start('pw'))).toEqual(['Ada (migrated)']);
    });

    it('if the browser cannot list its databases when encryption is turned on, then the previous plain database is deleted and no unprotected-copy warning is shown', async () => {
      Object.assign(indexedDB, { databases: undefined });
      await changeToEncrypted();

      const encrypted = await start('pw');

      expect(await hasPlainDatabaseLeft(encrypted)).toBe(false);
      expect(await idbExists('rxdb-dexie-mere_db_v2--1--user_documents')).toBe(
        false,
      );
      expect(await names(encrypted)).toEqual(['Ada']);
    });

    it('if the saved mode is plain when opening with a password, then EncryptionModeChangedError is thrown', async () => {
      await saveStorageState({ mode: 'plain', slot: 0, phase: 'ready' });

      await expect(start('pw')).rejects.toBeInstanceOf(
        EncryptionModeChangedError,
      );
    });

    describe('with unencrypted RxDB 13 records still on the device', () => {
      async function encryptAfterUpdate() {
        const plain = await start();
        const target: any = await createOtherModeDatabase({
          mode: 'encrypted',
          password: 'pw',
        });
        await target.user_documents.insert({ id: 'a', name: 'Ada (migrated)' });
        await switchToDatabase(target);
        await close(plain);
        await closeDatabase(target);
      }

      it('if a previous-release tab may be open after encryption, then the RxDB 13 records are kept until that tab closes', async () => {
        await rxDb13PlainCollection('user_documents', 0, [
          { id: 'a', name: 'Ada' },
        ]);
        await encryptAfterUpdate();
        jest.mocked(oldTabsMayBeOpen).mockResolvedValueOnce(true);

        const db = await start('pw');
        expect(await idbExists(rxDb13DexieIdb('user_documents', 0))).toBe(true);
        await close(db);

        await start('pw');
        expect(await idbExists(rxDb13DexieIdb('user_documents', 0))).toBe(
          false,
        );
      });

      it('if the previous release edits a record after encryption, then the RxDB 13 records are kept', async () => {
        await rxDb13PlainCollection('user_documents', 0, [
          { id: 'a', name: 'Ada', _meta: { lwt: 1 } },
        ]);
        await encryptAfterUpdate();
        await rxDb13PlainCollection('user_documents', 0, [
          { id: 'a', name: 'Ada, edited during a rollback', _meta: { lwt: 2 } },
        ]);

        await start('pw');

        expect(await idbExists(rxDb13DexieIdb('user_documents', 0))).toBe(true);
      });

      it('if deleting the RxDB 13 records is interrupted, then a later start finishes the deletion', async () => {
        await rxDb13PlainCollection('user_documents', 0, [
          { id: 'a', name: 'Ada' },
        ]);
        await encryptAfterUpdate();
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

      it('if only part of the RxDB 13 records remain after encryption, then getRxDb13Copies reports the plain copy', async () => {
        await rxDb13PlainCollection('user_documents', 0, [
          { id: 'a', name: 'Ada' },
        ]);
        await encryptAfterUpdate();
        await deleteIdb(RXDB13_DEXIE_INTERNAL_IDB);
        await saveStorageState({
          mode: 'encrypted',
          slot: 0,
          phase: 'ready',
        });

        expect(await getRxDb13Copies()).toMatchObject([
          {
            isUnprotected: true,
          },
        ]);
      });

      it('if only empty RxDB 13 databases remain after encryption, then getRxDb13Copies ignores them', async () => {
        await rxDb13PlainCollection('user_documents', 0, []);
        await saveStorageState({
          mode: 'encrypted',
          slot: 0,
          phase: 'ready',
        });

        expect(await getRxDb13Copies()).toEqual([]);
      });

      it('if storage switches to encrypted while uncopied RxDB 13 records exist, then those records are kept as unprotected', async () => {
        await rxDb13PlainCollection('user_documents', 0, [
          { id: 'a', name: 'Ada' },
        ]);
        await saveStorageState({
          mode: 'plain',
          slot: 0,
          phase: 'ready',
        });
        const plain = await start();
        expect(await getRxDb13Copies()).toMatchObject([
          {
            isUnprotected: false,
          },
        ]);
        const target: any = await createOtherModeDatabase({
          mode: 'encrypted',
          password: 'pw',
        });
        await switchToDatabase(target);
        await close(plain);
        await closeDatabase(target);

        await start('pw');

        expect(await idbExists(rxDb13DexieIdb('user_documents', 0))).toBe(true);
        expect(await getRxDb13Copies()).toMatchObject([
          {
            isUnprotected: true,
          },
        ]);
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
      expect(await hasPlainDatabaseLeft(db)).toBe(true);
      await close(db);

      jest.mocked(indexedDB.deleteDatabase).mockImplementation(realDelete);
      expect(await hasPlainDatabaseLeft(await start('pw'))).toBe(false);
    });

    it('when a new plain database is flushed, then the flush reaches the internal database and every collection', async () => {
      const db = await start();
      const flushed: string[] = [];
      const realPut = IDBObjectStore.prototype.put;
      jest.spyOn(IDBObjectStore.prototype, 'put').mockImplementation(function (
        this: IDBObjectStore,
        value,
        key,
      ) {
        if (value.id === '__mere_flush') {
          flushed.push(this.transaction.db.name);
        }
        return realPut.call(this, value, key);
      });

      await flushDatabase(db);

      expect(flushed).toHaveLength(1 + Object.keys(db.collections).length);
      expect(flushed).toContain('rxdb-dexie-mere_db_v2--0--_rxdb_internal');
    });

    it('if createOtherModeDatabase is given the mode in use, then an error is thrown and the records stay', async () => {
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
      await closeDatabase(leftover);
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
      await closeDatabase(leftover);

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
