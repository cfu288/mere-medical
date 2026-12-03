---
sidebar_position: 7
description: What happens to your records when Mere updates how it stores them
---

# The storage update

This version of Mere stores records in a new format. Each browser moves its own records the first time it opens the new version. Nothing is sent anywhere, and nothing needs to be done on the server.

## What you will see

- The first time you open Mere after the update, it shows **Updating your records** for a few seconds. If you use a password, this happens after you enter it.
- If Mere is still open in another tab from before the update, the new tab asks you to **close the other tab**. It continues by itself once you do. If you just changed something in that tab, wait a few seconds before you close it.
- Afterwards Mere works as before. Each device and each browser updates separately.

## Your records from before the update are kept

The update copies your records. It does not change or delete the old copy. That copy stays on the device until you delete it under **Settings → Data → Records from before the update**. Delete it once your records look right; export a backup first.

For a password-protected database, the new copy is encrypted record by record. The old copy stays encrypted as it was.

## If the update does not finish

Mere tries again on the next start. If it fails twice, it shows a recovery screen instead, with your old records untouched:

- **Try again**.
- **Download my records** saves a backup file made from the old copy.
- **Start with no records** opens an empty Mere, into which you can import that backup.
- **Copy diagnostic details** copies version and error information, without any record content, for a bug report.

## For people who host Mere

- Deploy the new image as usual. There is no server-side migration.
- To roll back, deploy the previous image tag. The previous version opens the old copy of each user's records as long as they have not deleted it. Changes made after the update are not in that copy; records from patient portals come back with the next sync, and a connection may ask the user to sign in again.
- If a user returns to the new version after a rollback, Settings tells them when the old copy has changed since and lets them choose it.
- Mere must be served over HTTPS (or opened on `localhost`). On a plain `http://` address it now says so instead of showing a white screen.

## Backups

Backups exported by earlier versions still import. Importing a backup replaces your records only once the whole file has been read and written: a backup Mere cannot read, or an import that is interrupted, changes nothing.
