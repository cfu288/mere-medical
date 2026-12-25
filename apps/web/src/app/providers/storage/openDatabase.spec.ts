/* eslint-disable @typescript-eslint/no-explicit-any */
import { installFakeBrowserStorage } from '../../../test-utils/fakeBrowserStorage';
import {
  legacyEncryptedFile,
  legacyPlainCollection,
} from '../../../test-utils/legacyStorageFixtures';
import { readAppState, writeAppState } from './appState';
import { deleteIdb, idbExists } from './idb';
import {
  LEGACY_DEXIE_INTERNAL_IDB,
  legacyDexieIdb,
  legacyLokiFileExists,
  legacyPlainDatabases,
} from './legacy/names';
import { LegacyPasswordError } from './legacy/reader';
import { oldTabsMayBeOpen } from './oldTabs';
import { legacyStatus, startFresh } from './recovery';
import {
  commitDatabase,
  createReplacementDatabase,
  createOtherModeDatabase,
  destroyDatabase,
  ENCRYPTED_DATABASE_NAME,
  finishModeChange,
  flushDatabase,
  ModeChangedError,
  ModeChangeLostError,
  openAppDatabase,
  selectedMode,
  UpdateFailedError,
} from './openDatabase';
import {
  DamagedDatabaseError,
  RowStore,
  rowStoreIdbName,
  WrongPasswordError,
} from './rowStore';

jest.mock('./collections', () => ({
  databaseCollections: {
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
  },
}));
jest.mock('./oldTabs', () => ({
  ...jest.requireActual('./oldTabs'),
  waitForNoOldTabs: jest.fn().mockResolvedValue(undefined),
  oldTabsMayBeOpen: jest.fn(async () => false),
}));

let open: any[] = [];
async function start(password?: string) {
  const db = await openAppDatabase(password);
  open.push(db);
  return db as any;
}
async function close(db: any) {
  await db.close();
  open = open.filter((d) => d !== db);
}
const names = async (db: any) =>
  (await db.user_documents.find().exec()).map((d: any) => d.name).sort();

describe('opening the app database', () => {
  beforeEach(() => {
    installFakeBrowserStorage();
    jest.spyOn(console, 'debug').mockImplementation(() => undefined);
  });

  afterEach(async () => {
    for (const db of [...open]) await close(db).catch(() => undefined);
    jest.restoreAllMocks();
  });

  it('lets a user who was encrypted before the upgrade turn encryption off and on again', async () => {
    await legacyEncryptedFile('correct horse', {
      'user_documents-0': [{ id: 'a', name: 'Ada' }],
    });
    const encrypted = await start('correct horse');
    const plain: any = await createOtherModeDatabase(undefined);
    await plain.user_documents.insert({ id: 'a', name: 'Ada (migrated)' });
    await commitDatabase(plain, { user_documents: 1 });
    await close(encrypted);
    await plain.close();
    await close(await start());

    expect(await legacyStatus()).toMatchObject({
      exists: false,
      unprotected: false,
    });
  });

  it('can flush an unencrypted database without leaving anything behind', async () => {
    const db = await start();
    await db.user_documents.insert({ id: 'a', name: 'Ada' });

    await flushDatabase(db);

    expect(await names(db)).toEqual(['Ada']);
  });

  it('starts a new install empty and ready', async () => {
    const db = await start();

    expect(await names(db)).toEqual([]);
    expect(await readAppState()).toMatchObject({
      mode: 'plain',
      phase: 'ready',
    });
  });

  it('takes the mode from the durable record, else from the previous setting', async () => {
    expect(await selectedMode(true)).toBe('encrypted');
    await writeAppState({
      mode: 'plain',
      phase: 'ready',
      attempts: 0,
    });
    expect(await selectedMode(true)).toBe('plain');
  });

  describe('with unencrypted data from before the upgrade', () => {
    beforeEach(() =>
      legacyPlainCollection('user_documents', 0, [{ id: 'a', name: 'Ada' }]),
    );

    it('copies and migrates it once, and leaves it where it was until the next start', async () => {
      const old = legacyDexieIdb('user_documents', 0);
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

    it('replaces a partial copy left by an interrupted start', async () => {
      const first = await start();
      await first.user_documents.insert({ id: 'stray', name: 'half copied' });
      await close(first);
      await writeAppState({
        mode: 'plain',
        phase: 'copying',
        attempts: 1,
      });

      expect(await names(await start())).toEqual(['Ada (migrated)']);
      expect(await readAppState()).toMatchObject({
        phase: 'ready',
        attempts: 0,
      });
    });

    it('stops copying after two failed attempts, until the user chooses', async () => {
      await writeAppState({
        mode: 'plain',
        phase: 'copying',
        attempts: 2,
      });

      await expect(start()).rejects.toBeInstanceOf(UpdateFailedError);
    });

    it('cancels the copy when a previous-version tab wrote during it', async () => {
      const onCopied = () =>
        void legacyPlainCollection('user_documents', 0, [
          { id: 'b', name: 'Bob' },
        ]);

      await expect(
        openAppDatabase(undefined, { onCopied }),
      ).rejects.toMatchObject({ name: 'OldTabsOpenError' });
      expect(await readAppState()).toMatchObject({
        phase: 'copying',
        attempts: 0,
      });

      expect(await names(await start())).toEqual([
        'Ada (migrated)',
        'Bob (migrated)',
      ]);
    });
  });

  it('keeps no record id outside the encrypted rows once encryption is on', async () => {
    await legacyPlainCollection('user_documents', 0, [
      { id: 'patient-123', name: 'Ada', _meta: { lwt: 1 } },
    ]);
    const plain = await start();
    expect(JSON.stringify(await readAppState())).not.toContain('patient-123');
    const target: any = await createOtherModeDatabase('pw');
    await target.user_documents.insert({ id: 'patient-123' });
    await close(plain);
    await commitDatabase(target, { user_documents: 1 });
    await target.close();

    await finishModeChange('pw');

    expect((await readAppState())?.legacy).toBeUndefined();
  });

  it('ignores "start with no records" from a recovery screen that is out of date', async () => {
    const db = await start();
    await db.user_documents.insert({ id: 'a', name: 'Ada' });
    await close(db);

    await startFresh('plain');

    expect(await names(await start())).toEqual(['Ada']);
  });

  it('starts over from the other old copy when the previous release changed the password setting during an unfinished copy', async () => {
    await legacyPlainCollection('user_documents', 0, [
      { id: 'a', name: 'Ada' },
    ]);
    await writeAppState({
      mode: 'encrypted',
      phase: 'copying',
      attempts: 1,
    });

    await expect(start('pw')).rejects.toBeInstanceOf(ModeChangedError);

    expect(await selectedMode(true)).toBe('plain');
    expect(await names(await start())).toEqual(['Ada (migrated)']);
  });

  it('leaves no half-made unprotected copy when it starts over with a password', async () => {
    await writeAppState({
      mode: 'plain',
      phase: 'ready',
      attempts: 0,
    });
    const partial = await start();
    await partial.user_documents.insert({ id: 'a', name: 'Ada' });
    await close(partial);
    await writeAppState({
      mode: 'plain',
      phase: 'copying',
      attempts: 1,
    });
    await legacyEncryptedFile('pw', {
      'user_documents-0': [{ id: 'a', name: 'Ada' }],
    });

    await expect(start()).rejects.toBeInstanceOf(ModeChangedError);
    expect(await names(await start('pw'))).toEqual(['Ada (migrated)']);

    const left = (await indexedDB.databases()).map((d) => d.name);
    expect(left.filter((name) => name?.startsWith('rxdb-dexie-'))).toEqual([]);
  });

  it('offers the copy that was moved before an unrelated leftover', async () => {
    await legacyPlainCollection('user_documents', 0, [
      { id: 'x', name: 'Leftover' },
    ]);
    await legacyEncryptedFile('pw', {
      'user_documents-0': [{ id: 'a', name: 'Ada' }],
    });
    await writeAppState({
      mode: 'encrypted',
      phase: 'ready',
      attempts: 0,
      legacy: { mode: 'encrypted', fingerprint: 'before the rollback' },
    });

    expect((await legacyStatus()).changed).toBe('encrypted');
  });

  it('offers records the previous release saved after the old copy was deleted', async () => {
    await close(await start());
    await legacyPlainCollection('user_documents', 0, [
      { id: 'r', name: 'Rollback' },
    ]);

    expect(await legacyStatus()).toMatchObject({ changed: 'plain' });
  });

  describe('the copy from before the upgrade, later on', () => {
    const old = legacyDexieIdb('user_documents', 0);

    beforeEach(() =>
      legacyPlainCollection('user_documents', 0, [{ id: 'a', name: 'Ada' }]),
    );
    afterEach(() => {
      jest.restoreAllMocks();
      jest.mocked(oldTabsMayBeOpen).mockResolvedValue(false);
    });

    it('stays when the previous release wrote to it', async () => {
      await close(await start());
      await legacyPlainCollection('user_documents', 0, [
        { id: 'b', name: 'only here' },
      ]);

      await close(await start());

      expect(await idbExists(old)).toBe(true);
    });

    it('stays while a tab of the previous release may be open', async () => {
      await close(await start());
      jest.mocked(oldTabsMayBeOpen).mockResolvedValue(true);

      await close(await start());

      expect(await idbExists(old)).toBe(true);
    });

    it('stays when the new records are gone', async () => {
      const db = await start();
      await db.user_documents.find().remove();
      await close(db);

      await close(await start());

      expect(await idbExists(old)).toBe(true);
    });
  });

  describe('with encrypted data from before the upgrade', () => {
    beforeEach(() =>
      legacyEncryptedFile('correct horse', {
        'user_documents-0': [{ id: 'a', name: 'Ada' }],
      }),
    );

    it('creates nothing for a wrong password', async () => {
      await expect(start('wrong')).rejects.toBeInstanceOf(LegacyPasswordError);

      expect(await readAppState()).toBeUndefined();
      expect(await idbExists(rowStoreIdbName(ENCRYPTED_DATABASE_NAME))).toBe(
        false,
      );
    });

    it('copies it into encrypted rows that the same password opens', async () => {
      const db = await start('correct horse');
      expect(await names(db)).toEqual(['Ada (migrated)']);
      await close(db);

      await expect(start('wrong')).rejects.toBeInstanceOf(WrongPasswordError);
      expect(await names(await start('correct horse'))).toEqual([
        'Ada (migrated)',
      ]);
    });

    it('deletes the old file at the next start', async () => {
      await close(await start('correct horse'));
      expect(await legacyLokiFileExists()).toBe(true);

      expect(await names(await start('correct horse'))).toEqual([
        'Ada (migrated)',
      ]);
      expect(await legacyLokiFileExists()).toBe(false);
    });
  });

  describe('replacing the records with a backup', () => {
    async function replaceWith(
      current: any,
      docs: { id: string; name: string }[],
      expected = docs.length,
    ) {
      const replacement: any = await createReplacementDatabase(current);
      await replacement.user_documents.bulkInsert(docs);
      await commitDatabase(replacement, { user_documents: expected });
      await close(current);
      await replacement.close();
    }

    it.each([undefined, 'pw'])(
      'switches to the replacement at the next start and deletes the old records (password: %s)',
      async (password) => {
        const db = await start(password);
        await db.user_documents.insert({
          id: 'old',
          name: 'before the import',
        });

        await replaceWith(db, [{ id: 'new', name: 'from the backup' }]);

        expect(await names(await start(password))).toEqual(['from the backup']);
        expect(await readAppState()).toMatchObject({ slot: 1 });
        const [plain0, rows0] = await Promise.all([
          idbExists('rxdb-dexie-mere_db_v2--0--_rxdb_internal'),
          idbExists(rowStoreIdbName(ENCRYPTED_DATABASE_NAME)),
        ]);
        expect(plain0 || rows0).toBe(false);
      },
    );

    it('keeps the old records when the replacement did not survive', async () => {
      const db = await start();
      await db.user_documents.insert({ id: 'old', name: 'before the import' });
      await replaceWith(db, [{ id: 'new', name: 'from the backup' }], 2);

      await expect(start()).rejects.toBeInstanceOf(ModeChangeLostError);

      expect(await names(await start())).toEqual(['before the import']);
    });

    it('refuses a second import from the page the first one replaced', async () => {
      const db = await start();
      const replacement: any = await createReplacementDatabase(db);
      await replacement.user_documents.insert({ id: 'new', name: 'import' });
      await commitDatabase(replacement, { user_documents: 1 });
      await replacement.close();

      await expect(createReplacementDatabase(db)).rejects.toThrow(
        /just replaced/,
      );

      await close(db);
      expect(await names(await start())).toEqual(['import']);
    });

    it('goes back and forth between the two names over several imports', async () => {
      let db = await start();
      await replaceWith(db, [{ id: 'a', name: 'first import' }]);
      db = await start();
      await replaceWith(db, [{ id: 'b', name: 'second import' }]);

      expect(await names(await start())).toEqual(['second import']);
      expect(await readAppState()).toMatchObject({ slot: 0 });
    });
  });

  describe('changing the mode', () => {
    async function changeToEncrypted(copied: { id: string; name: string }[]) {
      const plain = await start();
      await plain.user_documents.insert({ id: 'a', name: 'Ada' });
      const target: any = await createOtherModeDatabase('pw');
      await target.user_documents.bulkInsert(copied);
      await commitDatabase(target, { user_documents: 1 });
      await close(plain);
      await target.close();
    }

    it('deletes the old copy at the next start, once the new one is seen to be complete', async () => {
      await changeToEncrypted([{ id: 'a', name: 'Ada' }]);
      expect(await readAppState()).toMatchObject({
        mode: 'encrypted',
        verify: { user_documents: 1 },
      });

      expect(await names(await start('pw'))).toEqual(['Ada']);
      expect(await readAppState()).toMatchObject({
        mode: 'encrypted',
        slot: 0,
        phase: 'ready',
      });
      expect((await readAppState())?.verify).toBeUndefined();
      expect(await idbExists('rxdb-dexie-mere_db_v2--0--_rxdb_internal')).toBe(
        false,
      );
    });

    it('goes back to the old copy when a crash lost part of the new one', async () => {
      await changeToEncrypted([]);

      await expect(start('pw')).rejects.toBeInstanceOf(ModeChangeLostError);

      expect(await selectedMode(true)).toBe('plain');
      expect(await names(await start())).toEqual(['Ada']);
      expect(await idbExists(rowStoreIdbName(ENCRYPTED_DATABASE_NAME))).toBe(
        false,
      );
    });

    it('goes back to the old copy when the new one cannot be opened at all', async () => {
      await changeToEncrypted([{ id: 'a', name: 'Ada' }]);
      jest.spyOn(console, 'error').mockImplementation(() => undefined);
      jest
        .spyOn(RowStore, 'open')
        .mockRejectedValueOnce(new DamagedDatabaseError(1));

      await expect(start('pw')).rejects.toBeInstanceOf(ModeChangeLostError);

      expect(await names(await start())).toEqual(['Ada']);
    });

    it('leaves no plaintext behind once the change is finished, before any unlock', async () => {
      await legacyPlainCollection('user_documents', 0, [
        { id: 'a', name: 'Ada' },
      ]);
      const plain = await start();
      const target: any = await createOtherModeDatabase('pw');
      await target.user_documents.insert({ id: 'a', name: 'Ada (migrated)' });
      await close(plain);
      await commitDatabase(target, { user_documents: 1 });
      await target.close();

      await finishModeChange('pw');

      const left = (await indexedDB.databases()).map((d) => d.name);
      expect(left.filter((name) => name?.startsWith('rxdb-dexie-'))).toEqual(
        [],
      );
      expect(await names(await start('pw'))).toEqual(['Ada (migrated)']);
    });

    it('does not act for a tab that still asks for the mode another tab just left', async () => {
      await changeToEncrypted([]);
      await expect(start('pw')).rejects.toBeInstanceOf(ModeChangeLostError);

      await expect(start('pw')).rejects.toBeInstanceOf(ModeChangedError);

      expect(await names(await start())).toEqual(['Ada']);
    });

    describe('with unencrypted data from before the upgrade still on the device', () => {
      async function encryptAfterUpgrade() {
        const plain = await start();
        const target: any = await createOtherModeDatabase('pw');
        await target.user_documents.insert({ id: 'a', name: 'Ada (migrated)' });
        await commitDatabase(target, { user_documents: 1 });
        await close(plain);
        await target.close();
      }

      it('deletes that plaintext too when it is still exactly what was copied', async () => {
        await legacyPlainCollection('user_documents', 0, [
          { id: 'a', name: 'Ada' },
        ]);
        await encryptAfterUpgrade();

        await start('pw');

        expect(await idbExists(legacyDexieIdb('user_documents', 0))).toBe(
          false,
        );
      });

      it('waits with deleting it while a tab of the previous release may be open', async () => {
        await legacyPlainCollection('user_documents', 0, [
          { id: 'a', name: 'Ada' },
        ]);
        await encryptAfterUpgrade();
        jest.mocked(oldTabsMayBeOpen).mockResolvedValueOnce(true);

        const db = await start('pw');
        expect(await idbExists(legacyDexieIdb('user_documents', 0))).toBe(true);
        await close(db);

        await start('pw');
        expect(await idbExists(legacyDexieIdb('user_documents', 0))).toBe(
          false,
        );
      });

      it('keeps it when the previous release wrote to it after the change was made', async () => {
        await legacyPlainCollection('user_documents', 0, [
          { id: 'a', name: 'Ada' },
        ]);
        await encryptAfterUpgrade();
        await legacyPlainCollection('user_documents', 0, [
          { id: 'b', name: 'written during a rollback' },
        ]);

        await start('pw');

        expect(await idbExists(legacyDexieIdb('user_documents', 0))).toBe(true);
      });

      it('keeps it when the previous release edited a record in it, which changes no count', async () => {
        await legacyPlainCollection('user_documents', 0, [
          { id: 'a', name: 'Ada', _meta: { lwt: 1 } },
        ]);
        await encryptAfterUpgrade();
        await legacyPlainCollection('user_documents', 0, [
          { id: 'a', name: 'Ada, edited during a rollback', _meta: { lwt: 2 } },
        ]);

        await start('pw');

        expect(await idbExists(legacyDexieIdb('user_documents', 0))).toBe(true);
      });

      it('finishes deleting it on a later start after an interruption', async () => {
        await legacyPlainCollection('user_documents', 0, [
          { id: 'a', name: 'Ada' },
        ]);
        await encryptAfterUpgrade();
        const realDelete = indexedDB.deleteDatabase.bind(indexedDB);
        const spy = jest
          .spyOn(indexedDB, 'deleteDatabase')
          .mockImplementation((name) => {
            if (name.endsWith('mere_db--0--_rxdb_internal'))
              throw new Error('stopped');
            return realDelete(name);
          });
        jest.spyOn(console, 'error').mockImplementation(() => undefined);
        await close(await start('pw'));
        spy.mockRestore();

        await start('pw');

        expect(await legacyPlainDatabases()).toEqual([]);
      });

      it('still reports it when only part of it is left', async () => {
        await legacyPlainCollection('user_documents', 0, [
          { id: 'a', name: 'Ada' },
        ]);
        await encryptAfterUpgrade();
        await deleteIdb(LEGACY_DEXIE_INTERNAL_IDB);
        await writeAppState({
          mode: 'encrypted',
          phase: 'ready',
          attempts: 0,
        });

        expect(await legacyStatus()).toMatchObject({
          exists: true,
          unprotected: true,
        });
      });

      it('ignores the empty databases the previous release leaves after encrypting', async () => {
        await legacyPlainCollection('user_documents', 0, []);
        await writeAppState({
          mode: 'encrypted',
          phase: 'ready',
          attempts: 0,
        });

        expect(await legacyStatus()).toMatchObject({
          exists: false,
          unprotected: false,
        });
      });

      it('keeps it when it was never copied (the user started with no records)', async () => {
        await legacyPlainCollection('user_documents', 0, [
          { id: 'a', name: 'Ada' },
        ]);
        await writeAppState({
          mode: 'plain',
          phase: 'ready',
          attempts: 0,
        });
        const plain = await start();
        expect(await legacyStatus()).toMatchObject({
          unprotected: false,
        });
        const target: any = await createOtherModeDatabase('pw');
        await commitDatabase(target, { user_documents: 0 });
        await close(plain);
        await target.close();

        await start('pw');

        expect(await idbExists(legacyDexieIdb('user_documents', 0))).toBe(true);
        expect(await legacyStatus()).toMatchObject({ unprotected: true });
      });
    });

    it('cannot go back to the old copy once it has started deleting it', async () => {
      await changeToEncrypted([{ id: 'a', name: 'Ada' }]);
      const realDelete = indexedDB.deleteDatabase.bind(indexedDB);
      jest.spyOn(indexedDB, 'deleteDatabase').mockImplementation(() => {
        throw new Error('stopped');
      });
      await expect(start('pw')).rejects.toThrow('stopped');
      jest.mocked(indexedDB.deleteDatabase).mockImplementation(realDelete);

      const state = await readAppState();
      expect(state).toMatchObject({ mode: 'encrypted' });
      expect(state?.verify).toBeUndefined();
      expect(state?.previous).toBeUndefined();
    });

    it('removes a copy in the other mode that an interrupted change never selected', async () => {
      const encrypted = await start('pw');
      await encrypted.user_documents.insert({ id: 'a', name: 'Ada' });
      const leftover: any = await createOtherModeDatabase(undefined);
      await leftover.user_documents.insert({ id: 'a', name: 'Ada' });
      await leftover.close();
      await close(encrypted);

      expect(await names(await start('pw'))).toEqual(['Ada']);
      expect(await idbExists('rxdb-dexie-mere_db_v2--0--_rxdb_internal')).toBe(
        false,
      );
    });

    it('starts the other mode clean after an interrupted change', async () => {
      const plain = await start();
      const leftover: any = await createOtherModeDatabase('old password');
      await leftover.user_documents.insert({ id: 'stale', name: 'partial' });
      await leftover.close();

      const target: any = await createOtherModeDatabase('new password');

      expect(await names(target)).toEqual([]);
      await destroyDatabase(target);
      await close(plain);
    });
  });
});
