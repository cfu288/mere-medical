# Storage

This folder opens and encrypts Mere's RxDB browser database. It also replaces
one database with another safely. This guide covers startup, passwords,
backups, and updates from RxDB 13.

Most feature code uses `useRxDb` in
[RxDbProvider.tsx](../app/providers/RxDbProvider.tsx). Only Settings imports
from this folder for encryption, backups, and older RxDB 13 databases.

## How to use this folder

Set up tab listeners, take the shared lock, read the mode, and open:

```ts
reloadWhenAnotherTabAsks();
announceCurrentTab();
await acquireSharedTabLock();
const mode = await readEncryptionMode(wasEncrypted);
const creds = mode === 'plain' ? { mode } : { mode, password };
const db = await openAppDatabase(creds, onProgress);
```

Always close a database with `closeDatabase` instead of `db.close()`. Calling
`db.close()` leaves encrypted connections and sync listeners open.

`openAppDatabase` throws these errors. `readEncryptionMode` also throws
`UnknownStorageStateError`:

- `EncryptionModeChangedError` means the mode changed, so reload the page.
- `SwitchUndoneError` means a switch failed and reverted, so ask to reload.
- `WrongPasswordError` and `RxDb13PasswordError` mean a wrong password.
- `DamagedDatabaseError` means internal encrypted rows could not decrypt.
- `UnknownStorageStateError` means the saved state is unknown, so stop.
- `OldTabChangedRecordsError` means an older tab wrote, so close old tabs.
- `UpdateFailedError` means the RxDB 13 update failed, so show recovery.

Taking the exclusive lock with `withExclusiveTabLock` throws
`OtherTabsOpenError` if another tab does not release it in time.

Reading a backup with `readBackup` throws `NotABackupError` for invalid or
empty files. It throws `UnknownBackupError` for an unknown collection version.

## Files

| File                                                       | Purpose                                       |
| ---------------------------------------------------------- | --------------------------------------------- |
| [openDatabase.ts](openDatabase.ts)                         | Startup, switch checks, and swaps             |
| [database.ts](database.ts)                                 | Opens, flushes, closes, and deletes databases |
| [storageState.ts](storageState.ts)                         | Tracks active database state on disk          |
| [rowStore.ts](rowStore.ts)                                 | Encrypted rows, keys, and IndexedDB database  |
| [encryptedRowsStorage.ts](encryptedRowsStorage.ts)         | Encrypted RxDB storage adapter                |
| [tabLock.ts](tabLock.ts)                                   | Tab locks and reload signals                  |
| [oldTabs.ts](oldTabs.ts)                                   | Detects tabs on the prior release             |
| [rxDb13/copyRxDb13Records.ts](rxDb13/copyRxDb13Records.ts) | Copies records from RxDB 13                   |
| [backup.ts](backup.ts)                                     | Reads, imports, and exports backups           |
| [recovery.ts](recovery.ts)                                 | Recovery actions and leftover checks          |
| [collections.ts](collections.ts)                           | Collection schemas and migrations             |
| [copyInto.ts](copyInto.ts)                                 | Batched copy and readback checks              |
| [migrateDocuments.ts](migrateDocuments.ts)                 | Migrates and deduplicates records             |
| [rxDb13/reader.ts](rxDb13/reader.ts)                       | Reads plain and encrypted RxDB 13             |
| [rxDb13/rxDb13Databases.ts](rxDb13/rxDb13Databases.ts)     | Old RxDB 13 databases on disk                 |
| [idb.ts](idb.ts)                                           | Promise helpers for IndexedDB                 |
| [schemaHashVersions.json](schemaHashVersions.json)         | RxDB 13 schema hash map                       |

## Where records are kept

Records live in IndexedDB. IndexedDB is the browser's local database on disk.
Demo mode runs in memory only. IndexedDB cannot rename a database, so each
mode has slots `0` and `1`, where slot `1` adds `_b` to the name:

- `mere_app_state` holds mode, slot, and phase, which is `copying`,
  `unconfirmed`, or `ready`. IndexedDB keeps these writes safe across crashes.
- Plain databases use Dexie. Dexie is RxDB's IndexedDB adapter. It creates an
  internal database and one per collection under `mere_db_v2` or `_b`.
- Encrypted databases use `mere_db_v2_encrypted-rows` or
  `mere_db_v2_encrypted_b-rows`.
- RxDB 13 uses `rxdb-dexie-mere_db--*` if plain and `IDBCatalog` if encrypted.

## Encryption design

[rowStore.ts](rowStore.ts) encrypts each record as one AES-GCM row. AES-GCM
encrypts data and detects tampering. A random data key protects the rows. The
password wraps that key with PBKDF2. PBKDF2 stretches passwords in the browser
to slow down guessing.

The header stores the wrapped key and PBKDF2 settings.
[rowStore.ts](rowStore.ts) uses HKDF to split the data key into two subkeys.
HKDF turns one secret key into separate keys for separate jobs:

- One subkey encrypts each row and binds it to the row key to catch swaps.
- The other subkey hashes each record ID into the row key. That hides IDs on
  disk while keeping edits in place.
- A corrupt internal row throws `DamagedDatabaseError`. Corrupt user rows are
  skipped and counted.
- [encryptedRowsStorage.ts](encryptedRowsStorage.ts) runs queries in memory
  because RxDB cannot query ciphertext.
- Every disk write commits with strict durability before memory updates.

Accepted limits:

- Disk snapshots reveal row counts, sizes, write order, and changed rows.
- Disk edits can restore older rows because rows have no version check.
- A lost password or a damaged header makes the database unreadable.
- Page code can read records once the user unlocks the database.
- Deleting a plain database may leave old traces on disk.
- Deleted records stay encrypted because Mere never runs RxDB cleanup.
- No outside cryptographer has reviewed this design.

## Storage phases

[storageState.ts](storageState.ts) tracks the phase of a user's records in
`mere_app_state`. [storageState.spec.ts](storageState.spec.ts) compares this
diagram with the code and prints the right one when they differ.

```mermaid
stateDiagram-v2
  [*] --> ready: STARTED_EMPTY
  [*] --> copying: COPY_STARTED, COPY_SOURCE_CHANGED
  ready --> unconfirmed: SWITCHED
  ready --> ready: RXDB13_DELETED
  copying --> ready: STARTED_EMPTY, COPY_FINISHED
  copying --> copying: COPY_STARTED, COPY_POSTPONED, COPY_RETRIED, COPY_SOURCE_CHANGED
  unconfirmed --> ready: SWITCH_CONFIRMED, SWITCH_UNDONE
  unconfirmed --> unconfirmed: RXDB13_DELETED
```

- In `copying`, RxDB 13 records are still being copied into slot `0`.
- In `unconfirmed`, a new database awaits startup checks while `previous`
  stays on disk. `SWITCH_CONFIRMED` keeps the new database as `ready`.
  `SWITCH_UNDONE` reverts to `previous` as `ready`.
- In `ready`, the active database holds the user's records for normal use.
- Some actions also have conditions not shown here. `COPY_STARTED` requires
  the same `mode` while copying. `COPY_POSTPONED` requires nonzero `attempts`.

## Replacing a database

Every swap builds a new database beside the old one, checks it, and switches:

1. Take the exclusive tab lock. An RxDB 13 update uses the startup lock.
2. Delete any target database and copy records with [copyInto.ts](copyInto.ts).
3. Flush a plain database with [database.ts](database.ts) and update state.
4. On the next open, check `unconfirmed` counts, mark `ready`, and delete the
   old database.

Three flows replace a database:

- [rxDb13/copyRxDb13Records.ts](rxDb13/copyRxDb13Records.ts) copies an RxDB 13
  database to slot `0` and marks it `ready`. It saves a fingerprint of counts
  and save times. Later opens delete the old database if it is unchanged, no
  old tabs appear open, and the new database has undamaged records.
- [changeEncryption.ts](../features/settings/hooks/changeEncryption.ts) swaps
  modes into slot `0`. It blocks on damaged records when turning encryption off.
  It blocks on uncopied plain RxDB 13 databases when turning encryption on. It
  cancels on local writes. It confirms with `finishSwitch`.
- [RxDbProvider.tsx](../app/providers/RxDbProvider.tsx) and
  [backup.ts](backup.ts) import a backup into the other slot of the same mode.
  Encrypted imports reuse the current key. The page then reloads to confirm.

Interruptions work like this:

- An RxDB 13 update allows two copy attempts across page loads. If the first
  fails, the next open deletes the partial database and tries once more. After
  a second failure or a read error, startup throws `UpdateFailedError`.
- A stop before `mere_app_state` updates keeps the old database active. The
  next open deletes the unfinished database.
- A stop after `mere_app_state` updates lets the next open confirm the switch
  and delete the old database. Failed deletions retry on later opens. If
  confirmation fails except for `WrongPasswordError`, startup reverts.
- Uncopied RxDB 13 databases stay on disk until the user removes them.

## Several open tabs

- Normal tabs share a Web Lock on `mere-db` via [tabLock.ts](tabLock.ts). A Web
  Lock is a browser lock shared across tabs.
- Startup locks `mere-start` so two tabs never copy or delete databases at once.
- Swaps send a reload over a `BroadcastChannel` and wait for an exclusive lock.
  A `BroadcastChannel` sends messages between open tabs on the same site.
- Plain databases use RxDB multi instance sync.
- Encrypted databases sync in [encryptedRowsStorage.ts](encryptedRowsStorage.ts)
  with a write lock, a disk counter, a `BroadcastChannel`, and fallback checks.
- [oldTabs.ts](oldTabs.ts) asks [service-worker.ts](../service-worker.ts) for
  open tabs on the prior release. A service worker is a background script that
  can see open tabs.

## Upgrading RxDB

[encryptedRowsStorage.ts](encryptedRowsStorage.ts) uses private RxDB internals,
such as `internals.documents`, `internals.byIndex`, and `ensurePersistence`.
[database.ts](database.ts) relies on Dexie database names and `attachments`.
Upgrades can break these details without TypeScript errors.

Run `npx nx run web:test-rxdb-storage` and `npx nx test web` after an upgrade,
and check [openDatabase.spec.ts](openDatabase.spec.ts).
[setup.ts](../../rxdb-storage-suite/setup.ts) skips attachment and cleanup
tests because encrypted storage refuses attachments and throws in `cleanup`.
Encrypted storage only erases rows in `remove`.
