import { RxDatabase } from 'rxdb';
import { Observable } from 'rxjs';
import { map } from 'rxjs/operators';
import { DatabaseCollections } from '../app/providers/DatabaseCollections';
import { UserPreferencesDocument } from '../models/user-preferences/UserPreferences.type';
import { insertOrFindById } from './insertOrFindById';

export function defaultUserPreferences(
  userId: string,
): UserPreferencesDocument {
  return { id: userId, user_id: userId, use_proxy: false };
}

export async function createUserPreferencesIfNone(
  db: RxDatabase<DatabaseCollections>,
  userId: string,
): Promise<boolean> {
  const stored = await db.user_preferences
    .findOne({ selector: { user_id: userId } })
    .exec();
  if (stored) {
    return false;
  }
  const { inserted } = await insertOrFindById(
    db.user_preferences,
    defaultUserPreferences(userId),
  );
  return inserted;
}

export function watchUserPreferences(
  db: RxDatabase<DatabaseCollections>,
  userId: string,
): Observable<UserPreferencesDocument | null> {
  return db.user_preferences
    .findOne({ selector: { user_id: userId } })
    .$.pipe(
      map((doc) =>
        doc ? (doc.toMutableJSON() as UserPreferencesDocument) : null,
      ),
    );
}

export async function updateUserPreferences(
  db: RxDatabase<DatabaseCollections>,
  userId: string,
  updates: Omit<Partial<UserPreferencesDocument>, 'id' | 'user_id'>,
): Promise<void> {
  const stored = await db.user_preferences
    .findOne({ selector: { user_id: userId } })
    .exec();
  const doc =
    stored ??
    (
      await insertOrFindById(
        db.user_preferences,
        defaultUserPreferences(userId),
      )
    ).doc;
  await doc.incrementalPatch(updates);
}
