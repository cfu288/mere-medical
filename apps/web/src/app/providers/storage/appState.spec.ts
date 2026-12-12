import { installFakeBrowserStorage } from '../../../test-utils/fakeBrowserStorage';
import { readAppState, writeAppState } from './appState';

describe('app state record', () => {
  beforeEach(installFakeBrowserStorage);

  it('is absent on a first start', async () => {
    expect(await readAppState()).toBeUndefined();
  });

  it('keeps the last state written', async () => {
    await writeAppState({
      mode: 'plain',
      phase: 'copying',
      attempts: 1,
      cleanup: [],
    });
    await writeAppState({
      mode: 'encrypted',
      phase: 'ready',
      attempts: 0,
      cleanup: ['plain:0'],
    });

    expect(await readAppState()).toEqual({
      mode: 'encrypted',
      phase: 'ready',
      attempts: 0,
      cleanup: ['plain:0'],
    });
  });
});
