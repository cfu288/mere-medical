import { readAppState, writeAppState, type Mode } from './appState';
import { exportLegacyBackup } from './backup';
import { databaseCollections } from './collections';
import { deleteLegacyLokiFile, deleteLegacyPlain } from './legacy/names';
import type { CollectionSpec } from './legacy/reader';
import {
  deleteCopiesOf,
  legacyHolds,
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
    if ((await readAppState())?.phase === 'ready') return;
    await deleteCopiesOf(mode);
    await writeAppState({ mode, phase: 'ready', attempts: 0, cleanup: [] });
  });
}

// Permanently deletes the records from before the update.
export async function deleteLegacy(): Promise<void> {
  await deleteLegacyPlain();
  await deleteLegacyLokiFile();
  const state = await readAppState();
  if (state?.legacy) await writeAppState({ ...state, legacy: undefined });
}

export type LegacyStatus = {
  exists: boolean;
  changed: boolean;
  expires: boolean;
  unprotected: boolean;
  restoreMode?: Mode;
};

export async function legacyStatus(): Promise<LegacyStatus> {
  const state = await readAppState();
  const held: Mode[] = [];
  for (const mode of ['plain', 'encrypted'] as const) {
    if (state && (await legacyHolds(mode))) held.push(mode);
  }
  const copied =
    state?.legacy &&
    held.includes(state.legacy.mode) &&
    (await legacyIntact(state.legacy))
      ? state.legacy.mode
      : undefined;
  const uncopied = held.filter((mode) => mode !== copied);
  return {
    exists: held.length > 0,
    changed: uncopied.length > 0,
    expires: held.length > 0 && uncopied.length === 0,
    unprotected: state?.mode === 'encrypted' && held.includes('plain'),
    restoreMode:
      uncopied.find((mode) => mode === state?.legacy?.mode) ?? uncopied[0],
  };
}

// Makes the next start replace the current records
// with the ones from before the update.
export async function copyLegacyAgain(): Promise<void> {
  await withExclusive(async () => {
    const state = await readAppState();
    if (state?.phase === 'copying') return;
    const mode = (await legacyStatus()).restoreMode;
    if (!state || !mode) throw new Error('there is no older copy to use');
    await writeAppState({
      mode,
      slot: mode === state.mode && !state.slot ? 1 : 0,
      phase: 'copying',
      attempts: 0,
      legacy: state.legacy,
      cleanup: [],
      previous: { mode: state.mode, slot: state.slot ?? 0 },
    });
  });
}
