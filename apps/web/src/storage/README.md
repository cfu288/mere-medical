# Storage

Decides which database holds the user's records, opens it (`openAppDatabase`),
and changes it safely (RxDB 13 to 17 update, encryption toggle, backup import).

## Where records live

- **Unencrypted**: an RxDB Dexie database named `mere_db_v2` (or `mere_db_v2_b`
  for slot 1).
- **Encrypted**: `mere_db_v2_encrypted` (or `mere_db_v2_encrypted_b` for
  slot 1), where RxDB queries an in-memory copy and each document is an
  AES-GCM encrypted row in IndexedDB (`rowStore.ts` holds the row format and
  keys; `encryptedRowsStorage.ts` wraps it for RxDB).

## Encryption design

- **One encrypted row per record, not one encrypted file.** Saving a single
  change does not rewrite every record.
- **The password only unlocks a random data key and never encrypts records.** A
  future password change can re-encrypt just that key without touching any
  records (the app does not offer this yet).
- **PBKDF2 with a high round count rather than Argon2.** Browsers have PBKDF2
  built in while Argon2 needs a WebAssembly library; the round count is stored
  with the data so it can be raised for new databases.
- **Separate keys for encrypting rows and for naming rows.** No key does two
  jobs.
- **Record IDs are hidden with a keyed hash.** The same record always maps to
  the same row so it can be replaced, while the ID cannot be read or guessed
  from disk.
- **Each row is bound to its name.** Moving encrypted contents to another row is
  detected as damage.
- **Queries run on a decrypted copy in memory.** A database cannot sort or
  filter encrypted values; the trade-off is memory use and unlock time that grow
  with the number of records.
- **Writes reach disk before memory and finish only once durable.** A crash
  must not lose a save the user was told succeeded.

Accepted limits:

- Someone with the disk can see the number of rows, their sizes, and write
  order.
- A lost password or lost header makes records unrecoverable.
- Code running in the page while unlocked can read the records.
- Someone who can write to the disk can replace a row with an older copy and
  it still opens, because rows carry no authenticated version.
- Someone with two copies of the disk can tell which rows changed, because a
  record's row name never changes.
- Turning encryption on cannot guarantee earlier unencrypted traces are gone
  from disk, because browsers do not let a page force that cleanup.
- Records the user deletes stay on the device as encrypted rows, marked as
  deleted, because Mere does not install the RxDB cleanup plugin that would
  erase them.
- No outside cryptographer has reviewed the design.

## Storage state and slots

`storageState.ts` stores one durable record in IndexedDB (`mere_app_state`)
with the active `mode` (`plain` or `encrypted`), `slot`, and `phase`
(`copying`, `unconfirmed`, or `ready`). `unconfirmed` also holds
`expectedCounts` and `previous`. All updates go through `storageStateReducer`
via `updateStorageState` in one transaction: disallowed transitions throw, and
an unknown saved state stops startup with nothing deleted.

Each mode has two database names: slot `0` and slot `1` (suffix `_b`). Because
IndexedDB cannot rename a database, a replacement is built in the inactive slot
and activated by one durable state write. Backup imports use slots; encryption
changes do not because the two modes already have different names.

## Changing databases

Every change builds the new copy beside the old one, verifies it, and flips the
state record with one durable write. The first RxDB 13 copy goes straight to
`ready`; only encryption changes and backup imports go through `unconfirmed`.
After an encryption change, the app reopens
and checks the new database and deletes every other `mere_db_v2*` database
before reporting success (`finishSwitch`); only a backup import or an
interrupted change leaves this cleanup to the next start. At each start, an
`unconfirmed` database must open and hold `expectedCounts` per collection; any
failure except a wrong password reverts to `previous`. When a change is undone,
startup shows a message with a reload button. Every `mere_db_v2*`
database other than the active one is then deleted, while old RxDB 13 databases
are kept if safety checks fail; a failed deletion is retried at the next start.
Any interruption leaves a complete database on disk (the active one,
`previous`, or the original RxDB 13 copy).

- **First start after update** (`rxDb13/copyRxDb13Records.ts`, `rxDb13/`):
  - **Copy**: copies RxDB 13 data with a fingerprint mapping each old
    database to a summary, leaving the original untouched so a rollback still
    finds it. After the update, the new database is always the one used.
  - **Delete**: `deleteRxDb13DatabaseIfSafe` deletes the old copy on the next
    start (or as part of an encryption change) if it is unchanged, no RxDB 13
    tab appears to be open, and the reopened database has at least one record
    and none damaged. A rollback after that start finds no records. If a
    condition fails or an old database is unreadable, the copy stays until
    it passes or the user deletes it in Settings.
  - **Leftovers**: if an older version left a plain copy behind when a
    password was set, or changed an old copy during a rollback, that copy is
    kept. Startup warns the user about uncopied or unprotected copies (skipping
    a warning if its check fails), and Settings can download readable copies as
    a backup file to import.
- **Encryption on or off** (`apps/web/src/features/settings/hooks/changeEncryption.ts`):
  copies records to the other mode's database (`copyInto` checks each record).
  If any write happened during the copy, it aborts; otherwise it commits and
  finishes via `finishSwitch`. Removing a password creates a plain `mere_db_v2`
  database on disk while the change runs. If interrupted, that plain database
  stays on disk until the change finishes or the next unlock deletes it.
- **Backup import** (`backup.ts`, from `apps/web/src/app/providers/RxDbProvider.tsx`):
  writes the backup into the inactive slot, verifies, and commits.

## Multiple tabs

Every non-demo tab holds a shared Web Lock (`tabLock.ts`). Changing the active
DB releases this tab's shared lock, takes the lock exclusively, and reloads
other tabs. Encrypted tabs are equal peers that take
a write lock and catch up from rows by sequence number. `oldTabs.ts` detects
RxDB 13 tabs (`waitForNoOldTabs`) so the user can close them before copying.
Without a service worker it returns at once; otherwise it stops waiting after
`MAX_UNANSWERED_COUNTS` unanswered counts and relies on the post-copy
fingerprint comparison to catch changes made by an old tab. `oldTabsMayBeOpen` returns `false` without a service
worker and `true` when the service worker does not answer.

## Upgrading RxDB

`encryptedRowsStorage.ts` uses non-public RxDB memory storage internals
(`internals.documents`, `internals.byIndex`, `ensurePersistence`), and
`database.ts` relies on RxDB's Dexie database names and `attachments` store
(checked by a test in `openDatabase.spec.ts`), so upgrades can break them
without a type error. Run `npx nx run web:test-rxdb-storage` and
the unit tests after bumping the version and before merging; it downloads
RxDB's storage tests for the installed version and runs them on encrypted
storage (CI runs it on non-draft PRs). Attachment tests and cleanup tests do not run,
because the storage refuses attachments and does not erase deleted records.

## Files

- `openDatabase.ts`: entry point; runs startup flow, confirms or undoes
  changes, and switches databases.
- `database.ts`: opens (`openDatabaseInSlot`, creating a missing database), flushes,
  closes, and deletes a database.
- `storageState.ts`: reads, validates, and durably transitions storage state.
- `rowStore.ts`: AES-GCM encrypted row format, keys, and IndexedDB store.
- `encryptedRowsStorage.ts`: RxDB storage over `rowStore.ts` and memory.
- `copyInto.ts`: verified batch copy routine shared by all three flows.
- `migrateDocuments.ts`: migrates records to current schemas for backups and
  the RxDB 13 copy.
- `backup.ts`: backup validation, write, and export (backups include
  `schemaVersion`, plus RxDB 13 export).
- `recovery.ts`: recovery-screen actions on failed copy, deleting RxDB 13
  databases, and checks for leftover copies used by startup warnings and
  Settings.
- `tabLock.ts`: shared/exclusive Web Lock and reload broadcast across tabs.
- `oldTabs.ts`: detects previous-release tabs through the service worker and
  defines the message names they share.
- `collections.ts`: RxDB collection schemas and migration strategies.
- `idb.ts`: promise helpers for IndexedDB requests, commits, and deletion.
- `schemaHashVersions.json`: maps RxDB 13 dump schema hashes to schema
  versions when `schemaVersion` is absent, and supplies known hashes when
  writing backups.
- `rxDb13/`: one-time RxDB 13 copy and `deleteRxDb13DatabaseIfSafe`
  (`copyRxDb13Records.ts`), read-only reader (`reader.ts`), and database
  helpers that find, read, and delete RxDB 13 databases (`rxDb13Databases.ts`).
