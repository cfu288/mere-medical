import { fireEvent, render, screen } from '@testing-library/react';
import { RxDatabase } from 'rxdb';

import { DatabaseCollections } from '../../app/providers/DatabaseCollections';
import { UserProvider } from '../../app/providers/UserProvider';
import {
  ClinicalDocument,
  ClinicalDocumentResourceType,
} from '../../models/clinical-document/ClinicalDocument.type';
import {
  cleanupTestDatabase,
  createTestDatabase,
} from '../../test-utils/createTestDatabase';
import { TestProviders } from '../../test-utils/TestProviders';
import SummaryTab, {
  ActionTypes,
  summaryReducer,
  SummaryState,
} from './SummaryTab';
import { HiddenIntersectionObserver } from '../../test-utils/intersectionObserver';
import { findSummaryPagePreferences } from '../../repositories/SummaryPagePreferencesRepository';

jest.mock('../../repositories/SummaryPagePreferencesRepository', () => {
  const actual = jest.requireActual(
    '../../repositories/SummaryPagePreferencesRepository',
  );
  return {
    ...actual,
    findSummaryPagePreferences: jest.fn(actual.findSummaryPagePreferences),
  };
});

function record(
  metadataId: string,
  resourceType: ClinicalDocumentResourceType,
  displayName: string,
  resource: Record<string, unknown>,
): ClinicalDocument {
  return {
    id: `conn-a|user-1|${metadataId}`,
    connection_record_id: 'conn-a',
    user_id: 'user-1',
    data_record: {
      raw: { resource },
      format: 'FHIR.R4',
      content_type: 'application/json',
      resource_type: resourceType,
      version_history: [],
    },
    metadata: {
      id: metadataId,
      date: '2022-01-13T12:00:00-05:00',
      display_name: displayName,
    },
  };
}

describe('SummaryTab', () => {
  let db: RxDatabase<DatabaseCollections>;

  beforeEach(async () => {
    window.IntersectionObserver = HiddenIntersectionObserver;
    db = await createTestDatabase();
    await db.user_documents.insert({
      id: 'user-1',
      is_selected_user: true,
      is_default_user: true,
    });
    await db.clinical_documents.bulkInsert([
      record('med-1', 'medicationstatement', 'Metformin 500 mg', {
        resourceType: 'MedicationStatement',
      }),
      record('cond-1', 'condition', 'Type 2 diabetes', {
        resourceType: 'Condition',
      }),
      record('imm-1', 'immunization', 'Influenza vaccine', {
        resourceType: 'Immunization',
      }),
      record('allergy-1', 'allergyintolerance', 'Penicillin', {
        resourceType: 'AllergyIntolerance',
        code: { text: 'Penicillin' },
      }),
      record('careplan-1', 'careplan', 'Diabetes plan', {
        resourceType: 'CarePlan',
        addresses: [{ id: 'a1', display: 'Diabetes care' }],
        goal: [{ id: 'g1', display: 'Lower A1c below 7' }],
      }),
      record('obs-1', 'observation', 'GLUCOSE', {
        resourceType: 'Observation',
      }),
    ]);
    await db.summary_page_preferences.insert({
      id: 'prefs-1',
      user_id: 'user-1',
      pinned_labs: ['conn-a|user-1|obs-1'],
    });
  });

  afterEach(async () => {
    jest.restoreAllMocks();
    await cleanupTestDatabase(db);
  });

  it('shows each kind of summary record of the user', async () => {
    render(
      <TestProviders db={db}>
        <UserProvider>
          <SummaryTab />
        </UserProvider>
      </TestProviders>,
    );

    await screen.findByText('Metformin 500 mg');
    screen.getByText('Type 2 diabetes');
    screen.getByText('Influenza vaccine (1)');
    screen.getByText('Penicillin');
    screen.getByText('- Lower A1c below 7');
    screen.getByText('GLUCOSE');
  });

  it('reports a failed load and loads the records on retry', async () => {
    jest.spyOn(console, 'error').mockImplementation(() => undefined);
    jest
      .mocked(findSummaryPagePreferences)
      .mockRejectedValueOnce(new Error('database closed'));
    render(
      <TestProviders db={db}>
        <UserProvider>
          <SummaryTab />
        </UserProvider>
      </TestProviders>,
    );

    await screen.findByText('Unable to load your records');
    fireEvent.click(screen.getByText('Try again'));

    await screen.findByText('Metformin 500 mg');
  });
});

describe('summaryReducer', () => {
  it('ignores a card change before the records have loaded', () => {
    const pending: SummaryState = { status: 'pending' };

    const state = summaryReducer(pending, {
      type: ActionTypes.UPDATE_CARD,
      data: { type: 'medications', order: 0, is_visible: false },
    });

    expect(state).toBe(pending);
  });

  it('hides a card after the records have loaded', () => {
    const completed: SummaryState = {
      status: 'completed',
      meds: [],
      cond: [],
      imm: [],
      careplan: [],
      allergy: [],
      pinned: [],
      cards: [{ type: 'medications', order: 0, is_visible: true }],
    };

    const state = summaryReducer(completed, {
      type: ActionTypes.UPDATE_CARD,
      data: { type: 'medications', order: 0, is_visible: false },
    });

    expect(state).toEqual({
      ...completed,
      cards: [{ type: 'medications', order: 0, is_visible: false }],
    });
  });
});
