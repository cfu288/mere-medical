// Lists every collection's schema and migration steps in one place, because
// opening a database, importing a backup and copying RxDB 13 records must all
// use the same ones.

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

export const databaseCollections = {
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

export type CollectionSpec = {
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  schema: { version: number; primaryKey: any };
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  migrationStrategies: Record<number, (doc: any) => any>;
};

export const collectionSpecs = databaseCollections as unknown as Record<
  string,
  CollectionSpec
>;
