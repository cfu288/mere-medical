import type { RxCollectionCreator } from 'rxdb';
import type { DatabaseCollections } from '../app/providers/DatabaseCollections';
import { ClinicalDocumentSchema } from '../models/clinical-document/ClinicalDocument.collection';
import { ClinicalDocumentMigrations } from '../models/clinical-document/ClinicalDocument.migration';
import { ConnectionDocumentSchema } from '../models/connection-document/ConnectionDocument.collection';
import { ConnectionDocumentMigrations } from '../models/connection-document/ConnectionDocument.migration';
import { InstanceConfigDocumentSchema } from '../models/instance-config/InstanceConfig.collection';
import { SummaryPagePreferencesSchema } from '../models/summary-page-preferences/SummaryPagePreferences.collection';
import { SummaryPagePreferencesMigrations } from '../models/summary-page-preferences/SummaryPagePreferences.migration';
import { UserDocumentSchema } from '../models/user-document/UserDocument.collection';
import { UserDocumentMigrations } from '../models/user-document/UserDocument.migration';
import { UserPreferencesDocumentSchema } from '../models/user-preferences/UserPreferences.collection';
import { UserPreferencesMigrations } from '../models/user-preferences/UserPreferences.migration';

export type CollectionSpec = Required<
  Pick<RxCollectionCreator, 'schema' | 'migrationStrategies'>
>;

export const databaseCollections: Record<
  keyof DatabaseCollections,
  CollectionSpec
> = {
  clinical_documents: {
    schema: ClinicalDocumentSchema,
    migrationStrategies: ClinicalDocumentMigrations,
  },
  connection_documents: {
    schema: ConnectionDocumentSchema,
    migrationStrategies: ConnectionDocumentMigrations,
  },
  user_documents: {
    schema: UserDocumentSchema,
    migrationStrategies: UserDocumentMigrations,
  },
  user_preferences: {
    schema: UserPreferencesDocumentSchema,
    migrationStrategies: UserPreferencesMigrations,
  },
  summary_page_preferences: {
    schema: SummaryPagePreferencesSchema,
    migrationStrategies: SummaryPagePreferencesMigrations,
  },
  instance_config: {
    schema: InstanceConfigDocumentSchema,
    migrationStrategies: {
      1: (oldDoc: Record<string, unknown>) => oldDoc,
      2: (oldDoc: Record<string, unknown>) => oldDoc,
      3: (oldDoc: Record<string, unknown>) => oldDoc,
      4: (oldDoc: Record<string, unknown>) => {
        oldDoc['ATHENA_CLIENT_ID'] = '';
        oldDoc['ATHENA_SANDBOX_CLIENT_ID'] = '';
        return oldDoc;
      },
      5: (oldDoc: Record<string, unknown>) => oldDoc,
    },
  },
};

export const collectionSpecs: Record<string, CollectionSpec> =
  databaseCollections;
