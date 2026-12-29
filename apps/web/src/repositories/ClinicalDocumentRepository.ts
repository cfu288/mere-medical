import { MangoQuerySelector, RxDatabase, RxDocument } from 'rxdb';
import { DatabaseCollections } from '../app/providers/DatabaseCollections';
import {
  ClinicalDocument,
  ClinicalDocumentResourceType,
  CreateClinicalDocument,
} from '../models/clinical-document/ClinicalDocument.type';

function toPlainRecord<T>(
  doc: RxDocument<ClinicalDocument>,
): ClinicalDocument<T> {
  return doc.toMutableJSON() as unknown as ClinicalDocument<T>;
}

export async function deleteDocumentsByConnectionId(
  db: RxDatabase<DatabaseCollections>,
  userId: string,
  connectionId: string,
): Promise<void> {
  await db.clinical_documents
    .find({
      selector: {
        user_id: userId,
        connection_record_id: connectionId,
      },
    })
    .remove();
}

export async function bulkUpsertDocuments<T>(
  db: RxDatabase<DatabaseCollections>,
  documents: CreateClinicalDocument<T>[],
): Promise<void> {
  await db.clinical_documents.bulkUpsert(
    documents as unknown as ClinicalDocument[],
  );
}

export async function createDocument<T>(
  db: RxDatabase<DatabaseCollections>,
  document: CreateClinicalDocument<T>,
): Promise<void> {
  await db.clinical_documents.insert(
    document as unknown as ClinicalDocument<T>,
  );
}

export async function findDocumentsByResourceType<T>(
  db: RxDatabase<DatabaseCollections>,
  userId: string,
  connectionId: string,
  resourceType: ClinicalDocumentResourceType,
): Promise<ClinicalDocument<T>[]> {
  const docs = await db.clinical_documents
    .find({
      selector: {
        user_id: userId,
        'data_record.resource_type': { $eq: resourceType },
        connection_record_id: connectionId,
      },
    })
    .exec();

  return docs.map((doc) => toPlainRecord<T>(doc));
}

export async function documentExistsByMetadataId(
  db: RxDatabase<DatabaseCollections>,
  userId: string,
  connectionId: string,
  metadataId: string,
): Promise<boolean> {
  const docs = await db.clinical_documents
    .find({
      selector: {
        $and: [
          { user_id: userId },
          { 'metadata.id': metadataId },
          { connection_record_id: connectionId },
        ],
      },
    })
    .exec();

  return docs.length > 0;
}

// Excludes missing, null, and empty dates without using `undefined`, which RxDB rejects in queries (error QU19).
const HAS_DATE = { $gt: '' } as const;

const TIMELINE_EXCLUDED_TYPES: ClinicalDocumentResourceType[] = [
  'patient',
  'careplan',
  'documentreference_attachment',
  'provenance',
];

interface TimelinePage {
  skip: number;
  limit: number;
  search?: string;
  types?: ClinicalDocumentResourceType[];
  dateFrom?: string;
  dateBefore?: string;
}

/** Reads dated timeline records newest first; `dateFrom` is inclusive, `dateBefore` exclusive. */
export async function findTimelineDocuments<T>(
  db: RxDatabase<DatabaseCollections>,
  userId: string,
  page: TimelinePage,
): Promise<ClinicalDocument<T>[]> {
  const search = page.search?.trim();
  const selector: MangoQuerySelector<ClinicalDocument> = {
    user_id: userId,
    'data_record.resource_type': {
      $nin: TIMELINE_EXCLUDED_TYPES,
      ...(page.types?.length ? { $in: page.types } : {}),
    },
    'metadata.date': {
      ...HAS_DATE,
      ...(page.dateFrom ? { $gte: page.dateFrom } : {}),
      ...(page.dateBefore ? { $lt: page.dateBefore } : {}),
    },
    ...(search
      ? {
          'metadata.display_name': {
            $regex: search.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'),
            $options: 'si',
          },
        }
      : {}),
  };
  const docs = await db.clinical_documents
    .find({ selector, sort: [{ 'metadata.date': 'desc' }] })
    .skip(page.skip)
    .limit(page.limit)
    .exec();
  return docs.map((doc) => toPlainRecord<T>(doc));
}

export async function findDocumentsByLoincCodes<T>(
  db: RxDatabase<DatabaseCollections>,
  userId: string,
  loincCodes: string[],
): Promise<ClinicalDocument<T>[]> {
  if (loincCodes.length === 0) {
    return [];
  }
  const docs = await db.clinical_documents
    .find({
      selector: {
        user_id: userId,
        'metadata.loinc_coding': { $in: loincCodes },
      },
    })
    .exec();
  return docs.map((doc) => toPlainRecord<T>(doc));
}

export async function findDocumentsByMetadataIds<T>(
  db: RxDatabase<DatabaseCollections>,
  userId: string,
  connectionId: string,
  metadataIds: string[],
): Promise<ClinicalDocument<T>[]> {
  const docs = await db.clinical_documents
    .find({
      selector: {
        user_id: userId,
        connection_record_id: connectionId,
        'metadata.id': { $in: metadataIds },
      },
    })
    .exec();
  return docs.map((doc) => toPlainRecord<T>(doc));
}

export async function findDatedDocumentsByResourceTypes<T>(
  db: RxDatabase<DatabaseCollections>,
  userId: string,
  resourceTypes: ClinicalDocumentResourceType[],
): Promise<ClinicalDocument<T>[]> {
  const docs = await db.clinical_documents
    .find({
      selector: {
        user_id: userId,
        'data_record.resource_type': { $in: resourceTypes },
        'metadata.date': HAS_DATE,
      },
      sort: [{ 'metadata.date': 'desc' }],
    })
    .exec();
  return docs.map((doc) => toPlainRecord<T>(doc));
}

export async function findAllDocumentsByResourceTypes<T>(
  db: RxDatabase<DatabaseCollections>,
  userId: string,
  resourceTypes: ClinicalDocumentResourceType[],
): Promise<ClinicalDocument<T>[]> {
  const docs = await db.clinical_documents
    .find({
      selector: {
        user_id: userId,
        'data_record.resource_type': { $in: resourceTypes },
      },
      sort: [{ 'metadata.date': 'desc' }],
    })
    .exec();
  return docs.map((doc) => toPlainRecord<T>(doc));
}

/** Reads the user's records in `ids` order, skipping missing ids. */
export async function findDocumentsByIds<T>(
  db: RxDatabase<DatabaseCollections>,
  userId: string,
  ids: string[],
): Promise<ClinicalDocument<T>[]> {
  const found = await db.clinical_documents.findByIds(ids).exec();
  return ids.flatMap((id) => {
    const doc = found.get(id);
    return doc && doc.user_id === userId ? [toPlainRecord<T>(doc)] : [];
  });
}

export async function findAttachment(
  db: RxDatabase<DatabaseCollections>,
  userId: string,
  connectionId: string,
  metadataId: string,
): Promise<ClinicalDocument | null> {
  const doc = await db.clinical_documents
    .findOne({
      selector: {
        user_id: userId,
        connection_record_id: connectionId,
        'metadata.id': metadataId,
      },
    })
    .exec();
  return doc ? (doc.toMutableJSON() as ClinicalDocument) : null;
}
