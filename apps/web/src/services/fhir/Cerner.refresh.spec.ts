import { RxDatabase } from 'rxdb';
import { DatabaseCollections } from '../../app/providers/DatabaseCollections';
import {
  cleanupTestDatabase,
  createTestDatabase,
} from '../../test-utils/createTestDatabase';
import { createSelectedTestUser } from '../../test-utils/userTestData';
import { createConnection } from '../../repositories/ConnectionRepository';
import { refreshCernerConnectionTokenIfNeeded } from './Cerner';

const config = {
  CERNER_CLIENT_ID: 'id',
  PUBLIC_URL: 'https://mere.example',
};

const expiredCernerConnection = {
  user_id: 'user-1',
  source: 'cerner' as const,
  name: 'Cerner Sandbox (R4)',
  location: 'https://fhir.cerner.example/r4/tenant-1',
  access_token: 'old-access-token',
  expires_at: 0,
  scope: 'openid fhirUser',
  id_token: 'id',
  refresh_token: 'r',
  auth_uri: 'https://oauth.cerner.example/tenant-1/authorize',
  token_uri: 'https://oauth.cerner.example/tenant-1/token',
  fhir_version: 'R4' as const,
};

describe('refreshCernerConnectionTokenIfNeeded', () => {
  let db: RxDatabase<DatabaseCollections>;
  const originalFetch = global.fetch;

  beforeEach(async () => {
    db = await createTestDatabase();
    await db.user_documents.insert(createSelectedTestUser({ id: 'user-1' }));
    global.fetch = jest.fn().mockResolvedValue({
      ok: true,
      json: async () => ({ access_token: 'new-access-token' }),
    });
  });

  afterEach(async () => {
    global.fetch = originalFetch;
    await cleanupTestDatabase(db);
  });

  it('saves the new token to the connection it refreshed when another connection has the same url', async () => {
    await createConnection(db, { ...expiredCernerConnection, id: 'conn-1' });
    const second = await createConnection(db, {
      ...expiredCernerConnection,
      id: 'conn-2',
    });

    await refreshCernerConnectionTokenIfNeeded(config, second, db);

    const saved = await db.connection_documents.find().exec();
    expect(
      saved.map((c) => [c.get('id'), c.get('access_token')]).sort(),
    ).toEqual([
      ['conn-1', 'old-access-token'],
      ['conn-2', 'new-access-token'],
    ]);
  });
});
