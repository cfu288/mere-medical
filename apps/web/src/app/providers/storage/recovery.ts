import { readAppState, writeAppState, type Mode } from './appState';
import { exportLegacyBackup } from './backup';
import { databaseCollections } from './collections';
import { deleteLegacyLokiFile, deleteLegacyPlain } from './legacy/names';
import type { CollectionSpec } from './legacy/reader';
import {
  deleteCopiesOf,
  legacyExists,
  legacyFingerprint,
  START_LOCK,
} from './openDatabase';
import { withExclusive } from './tabLock';

/**
 * What a user can do when the copy of pre-upgrade data keeps failing. Each
 * action only changes the app state record or deletes this format's own
 * copy; the pre-upgrade data is touched by nothing but `deleteLegacy`.
 */

/** Lets the next start copy again. A copy another tab finished meanwhile is left alone. */
export function retryUpdate(): Promise<void> {
  return navigator.locks.request(START_LOCK, async () => {
    const state = await readAppState();
    if (state?.phase === 'copying')
      await writeAppState({ ...state, attempts: 0 });
  }) as unknown as Promise<void>;
}

/** The pre-upgrade data as a backup file, made without the current database. */
export function downloadLegacy(password?: string): Promise<Blob> {
  return exportLegacyBackup(
    password === undefined
      ? { encrypted: false }
      : { encrypted: true, password },
    databaseCollections as unknown as Record<string, CollectionSpec>,
  );
}

/** Starts with an empty database; the pre-upgrade data stays where it is. */
export async function startFresh(mode: Mode): Promise<void> {
  await withExclusive(async () => {
    await deleteCopiesOf(mode);
    await writeAppState({ mode, phase: 'ready', attempts: 0, cleanup: [] });
  });
}

/** Deletes the data the previous release left; after this a rollback opens an empty app. */
export async function deleteLegacy(): Promise<void> {
  await deleteLegacyPlain();
  await deleteLegacyLokiFile();
}

export type LegacyStatus = {
  /** data from before the upgrade is still on this device */
  exists: boolean;
  /** the previous release changed it after it was copied (a rollback) */
  changed: boolean;
  /** it can be copied again: it is in the mode the user is in now */
  canRestore: boolean;
};

export async function legacyStatus(): Promise<LegacyStatus> {
  const state = await readAppState();
  const exists =
    !!state &&
    ((await legacyExists('plain')) || (await legacyExists('encrypted')));
  if (!state || !exists) {
    return { exists: false, changed: false, canRestore: false };
  }
  // The baseline describes the data in the mode it was copied from, whatever mode the user is in now.
  const changed =
    !!state.legacy &&
    state.legacy.fingerprint !== (await legacyFingerprint(state.legacy.mode));
  return {
    exists,
    changed,
    canRestore: await legacyExists(state.mode),
  };
}

/**
 * Replaces the current records with the data from before the upgrade at the
 * next start. Changes made since the upgrade are lost; the caller confirms.
 */
export async function copyLegacyAgain(): Promise<void> {
  const state = await readAppState();
  if (!state) return;
  await withExclusive(() =>
    writeAppState({
      mode: state.mode,
      phase: 'copying',
      attempts: 0,
      cleanup: [],
    }),
  );
}
