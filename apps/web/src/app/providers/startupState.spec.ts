import {
  DamagedDatabaseError,
  WrongPasswordError,
} from '../../storage/rowStore';
import { OldTabChangedRecordsError } from '../../storage/oldTabs';
import { UpdateFailedError } from '../../storage/rxDb13/copyRxDb13Records';
import { RxDb13PasswordError } from '../../storage/rxDb13/reader';
import { openFailedState } from './startupState';

describe('startup state', () => {
  it('if copying the RxDB 13 records fails, then the recovery screen is shown', () => {
    expect(openFailedState(new UpdateFailedError(), 'plain')).toEqual({
      status: 'needs-recovery',
      mode: 'plain',
    });
  });

  it.each([
    [new WrongPasswordError(), 'That password is not correct.'],
    [new RxDb13PasswordError(), 'That password is not correct.'],
    [
      new DamagedDatabaseError(1),
      'Your password is correct, but your saved records are damaged and cannot be opened. If you have a backup, you can import it on another device.',
    ],
    [
      new OldTabChangedRecordsError(),
      'Close other Mere tabs, then reload this page.',
    ],
    [
      new Error('QuotaExceededError'),
      'Your device is out of storage for Mere. Free some space and try again. Nothing was changed.',
    ],
    [
      new Error('unexpected'),
      'Mere could not open your records. Please try again.',
    ],
  ])(
    'if opening an encrypted database fails with %s, then the password screen shows the reason',
    (error, message) => {
      expect(openFailedState(error, 'encrypted')).toEqual({
        status: 'locked',
        error: message,
      });
    },
  );

  it('if opening an unencrypted database fails, then the failure screen is shown', () => {
    expect(openFailedState(new Error('unexpected'), 'plain')).toEqual({
      status: 'failed',
      message: 'Mere could not open your records. Please try again.',
    });
  });
});
