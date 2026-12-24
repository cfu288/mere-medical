import { render, screen } from '@testing-library/react';
import { MemoryRouter, Route, Routes } from 'react-router-dom';
import { RxDatabase } from 'rxdb';
import { DatabaseCollections } from '../../../app/providers/DatabaseCollections';
import { TestProviders } from '../../../test-utils/TestProviders';
import {
  cleanupTestDatabase,
  createTestDatabase,
} from '../../../test-utils/createTestDatabase';
import CernerRedirect from './CernerRedirect';

const mockHandleCallback = jest.fn();

jest.mock('@mere/fhir-oauth/react', () => ({
  useOAuthFlow: () => ({
    handleCallback: mockHandleCallback,
    clearSession: jest.fn(),
  }),
}));

jest.mock('../../../app/providers/UserProvider', () => ({
  useUser: () => ({ id: 'user-1' }),
}));

jest.mock('../../../app/providers/AppConfigProvider', () => ({
  ...jest.requireActual('../../../app/providers/AppConfigProvider'),
  useAppConfig: () => ({
    config: {
      CERNER_CLIENT_ID: 'cerner-id',
      PUBLIC_URL: 'https://mere.example',
    },
    isLoading: false,
  }),
}));

describe('CernerRedirect', () => {
  let db: RxDatabase<DatabaseCollections>;

  beforeEach(async () => {
    db = await createTestDatabase();
    localStorage.setItem(
      'cernerBaseUrl',
      'https://fhir.cerner.example/r4/tenant-1',
    );
    localStorage.setItem(
      'cernerAuthUrl',
      'https://oauth.cerner.example/tenant-1/authorize',
    );
    localStorage.setItem(
      'cernerTokenUrl',
      'https://oauth.cerner.example/tenant-1/token',
    );
    localStorage.setItem('cernerName', 'Cerner Sandbox (R4)');
    localStorage.setItem('cernerId', 'tenant-1');
    localStorage.setItem('cernerFhirVersion', 'R4');
  });

  afterEach(async () => {
    localStorage.clear();
    sessionStorage.clear();
    await cleanupTestDatabase(db);
  });

  it('saves the new tokens to the existing connection on reconnect', async () => {
    await db.connection_documents.insert({
      id: 'conn-1',
      user_id: 'user-1',
      source: 'cerner',
      name: 'Cerner Sandbox (R4)',
      location: 'https://fhir.cerner.example/r4/tenant-1',
      access_token: 'old-access-token',
      refresh_token: 'old-refresh-token',
      id_token: 'old-id-token',
      expires_at: 1600000000,
      scope: 'patient/*.read',
      auth_uri: 'https://oauth.cerner.example/tenant-1/authorize',
      token_uri: 'https://oauth.cerner.example/tenant-1/token',
      fhir_version: 'R4',
      last_sync_was_error: true,
    });
    mockHandleCallback.mockResolvedValue({
      accessToken: 'new-access-token',
      refreshToken: 'new-refresh-token',
      idToken: 'new-id-token',
      expiresAt: 1700003600,
      scope: 'patient/*.read offline_access',
      raw: {},
    });

    render(
      <TestProviders db={db}>
        <MemoryRouter initialEntries={['/cerner/callback?code=c&state=s']}>
          <Routes>
            <Route path="/cerner/callback" element={<CernerRedirect />} />
            <Route
              path="/connections"
              element={<span>Connections page</span>}
            />
          </Routes>
        </MemoryRouter>
      </TestProviders>,
    );
    await screen.findByText('Connections page');

    const saved = await db.connection_documents.find().exec();
    expect(saved.map((c) => c.toJSON())).toEqual([
      {
        id: 'conn-1',
        user_id: 'user-1',
        source: 'cerner',
        name: 'Cerner Sandbox (R4)',
        location: 'https://fhir.cerner.example/r4/tenant-1',
        access_token: 'new-access-token',
        refresh_token: 'new-refresh-token',
        id_token: 'new-id-token',
        expires_at: 1700003600,
        scope: 'patient/*.read offline_access',
        auth_uri: 'https://oauth.cerner.example/tenant-1/authorize',
        token_uri: 'https://oauth.cerner.example/tenant-1/token',
        fhir_version: 'R4',
        last_sync_was_error: false,
      },
    ]);
  });

  it('saves the new tokens to the connection the user chose to fix when another has the same url', async () => {
    const duplicate = {
      user_id: 'user-1',
      source: 'cerner' as const,
      name: 'Cerner Sandbox (R4)',
      location: 'https://fhir.cerner.example/r4/tenant-1',
      access_token: 'old-access-token',
      refresh_token: 'old-refresh-token',
      id_token: 'old-id-token',
      expires_at: 1600000000,
      scope: 'patient/*.read',
      auth_uri: 'https://oauth.cerner.example/tenant-1/authorize',
      token_uri: 'https://oauth.cerner.example/tenant-1/token',
      fhir_version: 'R4' as const,
    };
    await db.connection_documents.bulkInsert([
      { ...duplicate, id: 'conn-1' },
      { ...duplicate, id: 'conn-2' },
    ]);
    sessionStorage.setItem('cernerConnectionToFixId', 'conn-2');
    mockHandleCallback.mockResolvedValue({
      accessToken: 'new-access-token',
      refreshToken: 'new-refresh-token',
      idToken: 'new-id-token',
      expiresAt: 1700003600,
      scope: 'patient/*.read offline_access',
      raw: {},
    });

    render(
      <TestProviders db={db}>
        <MemoryRouter initialEntries={['/cerner/callback?code=c&state=s']}>
          <Routes>
            <Route path="/cerner/callback" element={<CernerRedirect />} />
            <Route
              path="/connections"
              element={<span>Connections page</span>}
            />
          </Routes>
        </MemoryRouter>
      </TestProviders>,
    );
    await screen.findByText('Connections page');

    const saved = await db.connection_documents.find().exec();
    expect(
      saved.map((c) => [c.get('id'), c.get('access_token')]).sort(),
    ).toEqual([
      ['conn-1', 'old-access-token'],
      ['conn-2', 'new-access-token'],
    ]);
  });

  it('saves the new tokens to the connection with the same url when the connection to fix is gone', async () => {
    await db.connection_documents.insert({
      id: 'conn-1',
      user_id: 'user-1',
      source: 'cerner',
      name: 'Cerner Sandbox (R4)',
      location: 'https://fhir.cerner.example/r4/tenant-1',
      access_token: 'old-access-token',
      refresh_token: 'old-refresh-token',
      id_token: 'old-id-token',
      expires_at: 1600000000,
      scope: 'patient/*.read',
      auth_uri: 'https://oauth.cerner.example/tenant-1/authorize',
      token_uri: 'https://oauth.cerner.example/tenant-1/token',
      fhir_version: 'R4',
    });
    sessionStorage.setItem('cernerConnectionToFixId', 'deleted-connection');
    mockHandleCallback.mockResolvedValue({
      accessToken: 'new-access-token',
      refreshToken: 'new-refresh-token',
      idToken: 'new-id-token',
      expiresAt: 1700003600,
      scope: 'patient/*.read offline_access',
      raw: {},
    });

    render(
      <TestProviders db={db}>
        <MemoryRouter initialEntries={['/cerner/callback?code=c&state=s']}>
          <Routes>
            <Route path="/cerner/callback" element={<CernerRedirect />} />
            <Route
              path="/connections"
              element={<span>Connections page</span>}
            />
          </Routes>
        </MemoryRouter>
      </TestProviders>,
    );
    await screen.findByText('Connections page');

    const saved = await db.connection_documents.find().exec();
    expect(saved.map((c) => [c.get('id'), c.get('access_token')])).toEqual([
      ['conn-1', 'new-access-token'],
    ]);
  });

  it('saves nothing when the connection to fix belongs to another vendor', async () => {
    await db.connection_documents.insert({
      id: 'epic-1',
      user_id: 'user-1',
      source: 'epic',
      name: 'Epic Hospital',
      location: 'https://fhir.epic.example/api/FHIR/R4/',
      access_token: 'epic-access-token',
      expires_at: 1600000000,
      scope: 'patient/*.read',
      client_id: 'epic-client',
      tenant_id: 'epic-tenant',
      patient: 'epic-patient',
      auth_uri: 'https://fhir.epic.example/oauth2/authorize',
      token_uri: 'https://fhir.epic.example/oauth2/token',
    });
    sessionStorage.setItem('cernerConnectionToFixId', 'epic-1');
    mockHandleCallback.mockResolvedValue({
      accessToken: 'new-access-token',
      refreshToken: 'new-refresh-token',
      idToken: 'new-id-token',
      expiresAt: 1700003600,
      scope: 'patient/*.read offline_access',
      raw: {},
    });

    render(
      <TestProviders db={db}>
        <MemoryRouter initialEntries={['/cerner/callback?code=c&state=s']}>
          <Routes>
            <Route path="/cerner/callback" element={<CernerRedirect />} />
            <Route
              path="/connections"
              element={<span>Connections page</span>}
            />
          </Routes>
        </MemoryRouter>
      </TestProviders>,
    );
    await screen.findAllByText(
      'This login does not match the connection you are fixing - try again',
    );

    const saved = await db.connection_documents.find().exec();
    expect(saved.map((c) => [c.get('source'), c.get('access_token')])).toEqual([
      ['epic', 'epic-access-token'],
    ]);
  });

  it('saves nothing when the login was for a different url than the connection to fix', async () => {
    await db.connection_documents.insert({
      id: 'conn-dstu2',
      user_id: 'user-1',
      source: 'cerner',
      name: 'Cerner Sandbox',
      location: 'https://fhir.cerner.example/dstu2/tenant-1',
      access_token: 'old-access-token',
      refresh_token: 'old-refresh-token',
      id_token: 'old-id-token',
      expires_at: 1600000000,
      scope: 'patient/*.read',
      auth_uri: 'https://oauth.cerner.example/tenant-1/authorize',
      token_uri: 'https://oauth.cerner.example/tenant-1/token',
      fhir_version: 'DSTU2',
    });
    await db.connection_documents.insert({
      id: 'conn-r4',
      user_id: 'user-1',
      source: 'cerner',
      name: 'Cerner Sandbox (R4)',
      location: 'https://fhir.cerner.example/r4/tenant-1',
      access_token: 'old-r4-access-token',
      refresh_token: 'old-refresh-token',
      id_token: 'old-id-token',
      expires_at: 1600000000,
      scope: 'patient/*.read',
      auth_uri: 'https://oauth.cerner.example/tenant-1/authorize',
      token_uri: 'https://oauth.cerner.example/tenant-1/token',
      fhir_version: 'R4',
    });
    sessionStorage.setItem('cernerConnectionToFixId', 'conn-dstu2');
    mockHandleCallback.mockResolvedValue({
      accessToken: 'new-access-token',
      refreshToken: 'new-refresh-token',
      idToken: 'new-id-token',
      expiresAt: 1700003600,
      scope: 'patient/*.read offline_access',
      raw: {},
    });

    render(
      <TestProviders db={db}>
        <MemoryRouter initialEntries={['/cerner/callback?code=c&state=s']}>
          <Routes>
            <Route path="/cerner/callback" element={<CernerRedirect />} />
            <Route
              path="/connections"
              element={<span>Connections page</span>}
            />
          </Routes>
        </MemoryRouter>
      </TestProviders>,
    );
    await screen.findAllByText(
      'This login does not match the connection you are fixing - try again',
    );

    const saved = await db.connection_documents.find().exec();
    expect(
      saved.map((c) => [c.get('id'), c.get('access_token')]).sort(),
    ).toEqual([
      ['conn-dstu2', 'old-access-token'],
      ['conn-r4', 'old-r4-access-token'],
    ]);
  });
});
