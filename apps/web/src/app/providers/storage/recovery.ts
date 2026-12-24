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

export async function startFresh(mode: Mode): Promise<void> {
  await withExclusive(async () => {
    await deleteCopiesOf(mode);
    await writeAppState({ mode, phase: 'ready', attempts: 0, cleanup: [] });
  });
}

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
  canRestore: boolean;
};

export async function legacyStatus(): Promise<LegacyStatus> {
  const state = await readAppState();
  const exists =
    !!state &&
    ((await legacyExists('plain')) || (await legacyExists('encrypted')));
  if (!state || !exists) {
    return {
      exists: false,
      changed: false,
      expires: false,
      canRestore: false,
    };
  }
  const changed =
    !!state.legacy &&
    state.legacy.fingerprint !== (await legacyFingerprint(state.legacy.mode));
  return {
    exists,
    changed,
    expires: !!state.legacy && !changed,
    canRestore: await legacyExists(state.mode),
  };
}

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
