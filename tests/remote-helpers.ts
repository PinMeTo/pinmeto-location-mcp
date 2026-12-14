import { createHash } from 'crypto';
import { loadSealKey } from '../src/remote/seal';
import type { RemoteSettings } from '../src/remote/settings';

export const testSettings: RemoteSettings = {
  mcpUrl: new URL('https://mcp.example.test/mcp'),
  issuer: 'https://auth.example.test',
  sealKey: loadSealKey('a-test-secret-that-is-long-enough-0123456789')
};

export const REDIRECT_URI = 'https://client.example.test/callback';
export const CODE_VERIFIER = 'v'.repeat(64);
export const CODE_CHALLENGE = createHash('sha256').update(CODE_VERIFIER).digest('base64url');

type App = { fetch: (request: Request) => Promise<Response> };

export function form(body: Record<string, string>): RequestInit {
  return {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams(body).toString()
  };
}

export async function registerClient(auth: App, redirectUris = [REDIRECT_URI]): Promise<string> {
  const response = await auth.fetch(
    new Request(`${testSettings.issuer}/register`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ redirect_uris: redirectUris, client_name: 'Test Client' })
    })
  );
  return (await response.json()).client_id;
}

export function authorizeParams(clientId: string, overrides: Record<string, string> = {}) {
  return {
    client_id: clientId,
    redirect_uri: REDIRECT_URI,
    response_type: 'code',
    code_challenge: CODE_CHALLENGE,
    code_challenge_method: 'S256',
    state: 'state-123',
    scope: 'mcp',
    resource: testSettings.mcpUrl.href,
    ...overrides
  };
}

/** Runs the whole flow and returns the token response body. */
export async function obtainTokens(
  auth: App,
  credentials: { accountId: string; appId: string; appSecret: string }
) {
  const clientId = await registerClient(auth);
  const authorize = await auth.fetch(
    new Request(
      `${testSettings.issuer}/authorize`,
      form({
        ...authorizeParams(clientId),
        account_id: credentials.accountId,
        app_id: credentials.appId,
        app_secret: credentials.appSecret
      })
    )
  );
  const location = authorize.headers.get('location');
  if (!location) throw new Error(`No redirect from /authorize (status ${authorize.status})`);
  const code = new URL(location).searchParams.get('code')!;
  const token = await auth.fetch(
    new Request(
      `${testSettings.issuer}/token`,
      form({
        grant_type: 'authorization_code',
        code,
        client_id: clientId,
        redirect_uri: REDIRECT_URI,
        code_verifier: CODE_VERIFIER
      })
    )
  );
  return { clientId, tokens: await token.json() };
}
