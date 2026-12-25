import { readAppState, writeAppState, type Mode } from './appState';
import { exportLegacyBackup } from './backup';
import { databaseCollections } from './collections';
import {
  deleteLegacyLokiFile,
  deleteLegacyPlain,
  legacyPlainHoldsRecords,
} from './legacy/names';
import type { CollectionSpec } from './legacy/reader';
import {
  deleteCopiesOf,
  legacyExists,
  legacyIntact,
  START_LOCK,
} from './openDatabase';
import { withExclusive } from './tabLock';

export function retryUpdate(): Promise<void> {
  return navigator.locks.request(START_LOCK, async () => {
    const state = await readAppState();
    if (state?.phase === 'copying')
      await writeAppState({ ...state, attempts: 0 });
  }) as unknown as Promise<void>;
}

export function downloadLegacy(password?: string): Promise<Blob> {
  return exportLegacyBackup(
    password === undefined
      ? { encrypted: false }
      : { encrypted: true, password },
    databaseCollections as unknown as Record<string, CollectionSpec>,
  );
}

// Deletes this mode's new databases and starts empty;
// the records from before the update stay.
export async function startFresh(mode: Mode): Promise<void> {
  await withExclusive(async () => {
    await deleteCopiesOf(mode);
    await writeAppState({ mode, phase: 'ready', attempts: 0, cleanup: [] });
  });
}

// Permanently deletes the records from before the update.
export async function deleteLegacy(): Promise<void> {
  const state = await readAppState();
  if (state?.legacy) await writeAppState({ ...state, legacy: undefined });
  await deleteLegacyPlain();
  await deleteLegacyLokiFile();
}

export type LegacyStatus = {
  exists: boolean;
  changed: boolean;
  expires: boolean;
  neverCopied: boolean;
  unprotected: boolean;
  canRestore: boolean;
};

export async function legacyStatus(): Promise<LegacyStatus> {
  const state = await readAppState();
  const plain = !!state && (await legacyPlainHoldsRecords());
  const exists = plain || (!!state && (await legacyExists('encrypted')));
  if (!state || !exists) {
    return {
      exists: false,
      changed: false,
      expires: false,
      neverCopied: false,
      unprotected: false,
      canRestore: false,
    };
  }
  const changed = !!state.legacy && !(await legacyIntact(state.legacy));
  return {
    exists,
    changed,
    expires: !!state.legacy && !changed,
    neverCopied: plain && state.legacy?.mode !== 'plain',
    unprotected: plain && state.mode === 'encrypted',
    canRestore: await legacyExists(state.mode),
  };
}

// Makes the next start replace the current records
// with the ones from before the update.
export async function copyLegacyAgain(): Promise<void> {
  const state = await readAppState();
  if (!state) return;
  await withExclusive(() =>
    writeAppState({
      mode: state.mode,
      slot: state.slot ? 0 : 1,
      phase: 'copying',
      attempts: 0,
      legacy: state.legacy,
      cleanup: [],
      previous: { mode: state.mode, slot: state.slot ?? 0 },
    }),
  );
}
