import { RxDatabase } from 'rxdb';
import { Observable } from 'rxjs';
import { map } from 'rxjs/operators';
import { DatabaseCollections } from '../app/providers/DatabaseCollections';
import { SummaryPagePreferences } from '../models/summary-page-preferences/SummaryPagePreferences.type';
import { insertOrFindById } from './insertOrFindById';

export async function findSummaryPagePreferences(
  db: RxDatabase<DatabaseCollections>,
  userId: string,
): Promise<SummaryPagePreferences | null> {
  const doc = await db.summary_page_preferences
    .findOne({ selector: { user_id: userId } })
    .exec();
  return doc ? (doc.toMutableJSON() as SummaryPagePreferences) : null;
}

export function watchSummaryPagePreferences(
  db: RxDatabase<DatabaseCollections>,
  userId: string,
): Observable<SummaryPagePreferences | null> {
  return db.summary_page_preferences
    .findOne({ selector: { user_id: userId } })
    .$.pipe(
      map((doc) =>
        doc ? (doc.toMutableJSON() as SummaryPagePreferences) : null,
      ),
    );
}

export async function togglePinnedLab(
  db: RxDatabase<DatabaseCollections>,
  userId: string,
  recordId: string,
): Promise<void> {
  const stored = await db.summary_page_preferences
    .findOne({ selector: { user_id: userId } })
    .exec();
  const doc =
    stored ??
    (
      await insertOrFindById(db.summary_page_preferences, {
        id: userId,
        user_id: userId,
        pinned_labs: [],
      })
    ).doc;
  await doc.incrementalModify((data) => {
    const pinned = data.pinned_labs || [];
    const updated = pinned.includes(recordId)
      ? pinned.filter((id) => id !== recordId)
      : [...pinned, recordId];
    return { ...data, pinned_labs: updated };
  });
}
