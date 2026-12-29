# Storage

Decides which database holds the user's records, opens it (`openAppDatabase`),
and changes it safely (RxDB 13 to 17 update, encryption toggle, backup
import).

## Where records live

- **Unencrypted**: an RxDB Dexie database named `mere_db_v2` (or `mere_db_v2_b`
  for slot 1).
- **Encrypted**: `mere_db_v2_encrypted` (or `mere_db_v2_encrypted_b` for slot
  1), where RxDB queries an in-memory copy and each document is an AES-GCM
  encrypted row in IndexedDB (`rowStore.ts`, `encryptedRowsStorage.ts`).

## Encryption design

- **One encrypted row per record, not one encrypted file.** Saving a single
  change does not rewrite every record.
- **The password only unlocks a random data key and never encrypts records.** A
  future password change can re-encrypt just that key without touching records.
- **PBKDF2 with a high round count rather than Argon2.** Browsers have PBKDF2
  built in while Argon2 needs WebAssembly; the round count is stored in the
  header so it can be raised for new databases.
- **Separate keys for encrypting rows and for naming rows.**
- **Record IDs are hidden with a keyed hash.** The same record always maps to
  the same row so it can be replaced, without exposing the ID on disk.
- **Each row is bound to its name.** Moving encrypted contents to another row is
  detected as damage.
- **Queries run on a decrypted copy in memory.** Databases cannot sort or
  filter encrypted values; memory use and unlock time grow with record count.
- **Writes reach disk before memory and finish only once durable.**

Accepted limits:

- Someone with the disk can see row counts, sizes, and write order.
- A lost password or lost header makes records unrecoverable.
- Code running in the page while unlocked can read the records.
- Someone who can write to disk can replace a row with an older copy (rows
  carry no authenticated version), and with two disk copies can tell which rows
  changed.
- Turning encryption on cannot guarantee earlier unencrypted traces are gone
  from disk.
- Deleted records stay on disk as encrypted rows marked deleted, because Mere
  does not install the RxDB cleanup plugin.
- No outside cryptographer has reviewed the design.

## Storage state and slots

`storageState.ts` stores one durable record in IndexedDB (`mere_app_state`) with
`mode` (`plain` or `encrypted`), `slot`, and `phase` (`copying`, `unconfirmed`,
or `ready`). `unconfirmed` also holds `expectedCounts` and `previous`. Updates
go through `storageStateReducer` via `updateStorageState` in one transaction:
disallowed transitions throw, and an unknown saved state stops startup with
nothing deleted.

Each mode has two slots: `0` and `1` (suffix `_b`). Because IndexedDB cannot
rename a database, backup imports build the replacement in the inactive slot and
activate it with one durable state write. Encryption changes use slot `0` in
the other mode.

## Changing databases

Every change builds the new copy beside the old one, verifies it, and flips the
state record with one durable write. The RxDB 13 copy goes straight to `ready`;
encryption changes and backup imports go through `unconfirmed`. After an
encryption change, `finishSwitch` reopens and verifies the new database and
deletes every other `mere_db_v2*` database before reporting success; backup
imports or interrupted changes leave cleanup to the next start. At startup, an
`unconfirmed` database must open and hold `expectedCounts` per collection; any
failure except a wrong password reverts to `previous` and prompts a reload.
Every `mere_db_v2*` database other than the active one is then deleted (retried
at next start if deletion fails), while old RxDB 13 databases are kept if
safety checks fail. Any interruption leaves a complete database on disk.

- **First start after update** (`rxDb13/copyRxDb13Records.ts`, `rxDb13/`):
  - **Copy**: copies RxDB 13 data with a fingerprint per database, leaving the
    original untouched for rollbacks. After the update, the new database is
    always used.
  - **Delete**: `deleteRxDb13DatabaseIfSafe` deletes the old copy on the next
    start (or after an encryption change) only if it is unchanged, no RxDB 13
    tab appears open, and the reopened database has at least one record and none
    damaged. A rollback after that start finds no records.
  - **Leftovers**: if an older version left a plain copy behind when a password
    was set, or changed an old copy during a rollback, that copy is kept.
    Startup warns about uncopied or unprotected copies, and Settings can
    download readable copies as a backup to import.
- **Encryption on or off**
  (`apps/web/src/features/settings/hooks/changeEncryption.ts`): copies records
  to the other mode's database, aborts if any write happened during the copy,
  and finishes via `finishSwitch`.
- **Backup import** (`backup.ts`, from
  `apps/web/src/app/providers/RxDbProvider.tsx`).

## Multiple tabs

Every non-demo tab holds a shared Web Lock (`tabLock.ts`). Changing the active
DB takes the lock exclusively and reloads other tabs. Encrypted tabs are equal
peers that take a write lock and catch up by sequence number. `oldTabs.ts`
detects RxDB 13 tabs (`waitForNoOldTabs`) so the user can close them before
copying; without a service worker it returns at once, and otherwise stops after
`MAX_UNANSWERED_COUNTS` and relies on the post-copy fingerprint check.
`oldTabsMayBeOpen` returns `false` without a service worker and `true` when it
does not answer.

## Upgrading RxDB

`encryptedRowsStorage.ts` uses non-public RxDB memory storage internals
(`internals.documents`, `internals.byIndex`, `ensurePersistence`), and
`database.ts` relies on RxDB's Dexie database names and `attachments` store
(tested in `openDatabase.spec.ts`), so upgrades can break them without a type
error. Run `npx nx run web:test-rxdb-storage` and the unit tests after bumping
RxDB; attachment and cleanup tests are skipped because encrypted storage refuses
attachments and does not erase deleted records.

## Files

- `openDatabase.ts`: startup flow, switch confirmation/undo, and database
  switching.
- `rowStore.ts`: AES-GCM encrypted row format, keys, and IndexedDB store.
- `encryptedRowsStorage.ts`: RxDB storage over `rowStore.ts` and memory.
- `recovery.ts`: recovery-screen actions, RxDB 13 deletion, and leftover-copy
  checks.
- `schemaHashVersions.json`: maps RxDB 13 schema hashes to versions for
  backups.
