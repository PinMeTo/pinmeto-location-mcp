import { beforeEach, describe, expect, it, vi } from 'vitest';
import axios from 'axios';
import { createAuthApp } from '../src/remote/auth-app';
import { createSealedTokenVerifier } from '../src/remote/verifier';
import {
  authorizeParams,
  CODE_VERIFIER,
  form,
  obtainTokens,
  REDIRECT_URI,
  registerClient,
  testSettings
} from './remote-helpers';

const good = { accountId: 'acct_1', appId: 'app_1', appSecret: 'secret_1' };
const basic = (id: string, secret: string) =>
  `Basic ${Buffer.from(`${id}:${secret}`).toString('base64')}`;

vi.mock('axios', async importOriginal => {
  const actual = (await importOriginal()) as any;
  return {
    default: {
      post: vi.fn(async (_url: string, _data: unknown, { headers }: any) => {
        if (headers.Authorization === basic('app_1', 'secret_1')) {
          return { data: { access_token: 'upstream-token' } };
        }
        throw Object.assign(new Error('Unauthorized'), {
          isAxiosError: true,
          response: { status: 401 }
        });
      }),
      get: vi.fn(async (url: string) => {
        if (url.includes('/v4/acct_1/locations')) return { data: { data: [] } };
        throw Object.assign(new Error('Forbidden'), {
          isAxiosError: true,
          response: { status: 403 }
        });
      })
    },
    isAxiosError: actual.isAxiosError
  };
});

const auth = createAuthApp(testSettings);
const url = (path: string) => `${testSettings.issuer}${path}`;

function postAuthorize(clientId: string, fields: Record<string, string>, overrides = {}) {
  return auth.fetch(
    new Request(url('/authorize'), form({ ...authorizeParams(clientId, overrides), ...fields }))
  );
}

const goodFields = { account_id: 'acct_1', app_id: 'app_1', app_secret: 'secret_1' };

beforeEach(() => {
  vi.mocked(axios.post).mockClear();
  vi.mocked(axios.get).mockClear();
});

describe('authorization server metadata', () => {
  it('advertises the code flow with PKCE and dynamic registration', async () => {
    const response = await auth.fetch(new Request(url('/.well-known/oauth-authorization-server')));
    expect(response.status).toBe(200);
    const body = await response.json();
    expect(body).toMatchObject({
      issuer: testSettings.issuer,
      authorization_endpoint: `${testSettings.issuer}/authorize`,
      token_endpoint: `${testSettings.issuer}/token`,
      registration_endpoint: `${testSettings.issuer}/register`,
      code_challenge_methods_supported: ['S256'],
      token_endpoint_auth_methods_supported: ['none']
    });
  });
});

describe('dynamic client registration', () => {
  it('registers https, loopback and native-app redirect URIs', async () => {
    const response = await auth.fetch(
      new Request(url('/register'), {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          redirect_uris: [REDIRECT_URI, 'http://127.0.0.1:5555/cb', 'cursor://app/callback']
        })
      })
    );
    expect(response.status).toBe(201);
    const body = await response.json();
    expect(body.client_id).toMatch(/^pmt1\./);
    expect(body.token_endpoint_auth_method).toBe('none');
  });

  it.each([
    ['plain http', 'http://evil.example.test/cb'],
    ['javascript scheme', 'javascript:alert(1)'],
    ['fragment', 'https://client.example.test/cb#x'],
    ['not a URL', 'nope']
  ])('rejects %s redirect URIs', async (_name, uri) => {
    const response = await auth.fetch(
      new Request(url('/register'), {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ redirect_uris: [uri] })
      })
    );
    expect(response.status).toBe(400);
    expect((await response.json()).error).toBe('invalid_redirect_uri');
  });
});

describe('GET /authorize', () => {
  it('renders the credentials form with the request carried in hidden fields', async () => {
    const clientId = await registerClient(auth);
    const response = await auth.fetch(
      new Request(url('/authorize?' + new URLSearchParams(authorizeParams(clientId))))
    );
    expect(response.status).toBe(200);
    expect(response.headers.get('x-frame-options')).toBe('DENY');
    const body = await response.text();
    expect(body).toContain('name="app_secret"');
    expect(body).toContain('value="state-123"');
    expect(body).toContain('Test Client');
  });

  it('shows an error instead of redirecting when the client is unknown', async () => {
    const response = await auth.fetch(
      new Request(url('/authorize?' + new URLSearchParams(authorizeParams('pmt1.bogus'))))
    );
    expect(response.status).toBe(400);
    expect(response.headers.get('location')).toBeNull();
  });

  it('shows an error instead of redirecting when the redirect URI is not registered', async () => {
    const clientId = await registerClient(auth);
    const response = await auth.fetch(
      new Request(
        url(
          '/authorize?' +
            new URLSearchParams(
              authorizeParams(clientId, { redirect_uri: 'https://evil.example.test/cb' })
            )
        )
      )
    );
    expect(response.status).toBe(400);
    expect(response.headers.get('location')).toBeNull();
  });

  it('accepts any port on a registered loopback redirect URI', async () => {
    const clientId = await registerClient(auth, ['http://127.0.0.1:1111/cb']);
    const response = await auth.fetch(
      new Request(
        url(
          '/authorize?' +
            new URLSearchParams(
              authorizeParams(clientId, { redirect_uri: 'http://127.0.0.1:2222/cb' })
            )
        )
      )
    );
    expect(response.status).toBe(200);
  });

  it('redirects with an error when PKCE is missing', async () => {
    const clientId = await registerClient(auth);
    const response = await auth.fetch(
      new Request(
        url('/authorize?' + new URLSearchParams(authorizeParams(clientId, { code_challenge: '' })))
      )
    );
    expect(response.status).toBe(302);
    const location = new URL(response.headers.get('location')!);
    expect(location.searchParams.get('error')).toBe('invalid_request');
    expect(location.searchParams.get('state')).toBe('state-123');
  });

  it('redirects with an error for a resource it does not serve', async () => {
    const clientId = await registerClient(auth);
    const response = await auth.fetch(
      new Request(
        url(
          '/authorize?' +
            new URLSearchParams(
              authorizeParams(clientId, { resource: 'https://other.example.test/mcp' })
            )
        )
      )
    );
    expect(new URL(response.headers.get('location')!).searchParams.get('error')).toBe(
      'invalid_target'
    );
  });
});

describe('POST /authorize', () => {
  it('issues a code after checking the credentials upstream', async () => {
    const clientId = await registerClient(auth);
    const response = await postAuthorize(clientId, goodFields);
    expect(response.status).toBe(302);
    const location = new URL(response.headers.get('location')!);
    expect(location.origin + location.pathname).toBe(REDIRECT_URI);
    expect(location.searchParams.get('code')).toMatch(/^pmt1\./);
    expect(location.searchParams.get('state')).toBe('state-123');
    expect(location.searchParams.get('iss')).toBe(testSettings.issuer);
    expect(axios.post).toHaveBeenCalledTimes(1);
    expect(axios.get).toHaveBeenCalledTimes(1);
  });

  it('re-renders the form without a code when the secret is wrong', async () => {
    const clientId = await registerClient(auth);
    const response = await postAuthorize(clientId, { ...goodFields, app_secret: 'wrong' });
    expect(response.status).toBe(401);
    expect(response.headers.get('location')).toBeNull();
    const body = await response.text();
    expect(body).toContain('App ID or App Secret is not correct');
    expect(body).not.toContain('wrong');
  });

  it('refuses an account ID that does not belong to the credentials', async () => {
    const clientId = await registerClient(auth);
    const response = await postAuthorize(clientId, { ...goodFields, account_id: 'acct_2' });
    expect(response.status).toBe(401);
    expect(await response.text()).toContain('Account ID does not match');
  });

  it('rejects an account ID that could alter the upstream URL without calling upstream', async () => {
    const clientId = await registerClient(auth);
    const response = await postAuthorize(clientId, { ...goodFields, account_id: '../admin' });
    expect(response.status).toBe(400);
    expect(axios.post).not.toHaveBeenCalled();
  });

  it('does not check credentials for an unregistered redirect URI', async () => {
    const clientId = await registerClient(auth);
    const response = await postAuthorize(clientId, goodFields, {
      redirect_uri: 'https://evil.example.test/cb'
    });
    expect(response.status).toBe(400);
    expect(axios.post).not.toHaveBeenCalled();
  });
});

describe('POST /token', () => {
  async function getCode() {
    const clientId = await registerClient(auth);
    const response = await postAuthorize(clientId, goodFields);
    const code = new URL(response.headers.get('location')!).searchParams.get('code')!;
    return { clientId, code };
  }

  function exchange(fields: Record<string, string>) {
    return auth.fetch(new Request(url('/token'), form(fields)));
  }

  it('exchanges a code for tokens the MCP server accepts', async () => {
    const { tokens } = await obtainTokens(auth, good);
    expect(tokens).toMatchObject({ token_type: 'Bearer', expires_in: 3600, scope: 'mcp' });

    const info = await createSealedTokenVerifier(testSettings.sealKey).verifyAccessToken(
      tokens.access_token
    );
    expect(info.extra?.credentials).toEqual(good);
    expect(info.resource?.href).toBe(testSettings.mcpUrl.href);
    expect(info.expiresAt).toBeGreaterThan(Date.now() / 1000);
    expect(tokens.access_token).not.toContain('secret_1');
  });

  it('rejects a wrong PKCE verifier', async () => {
    const { clientId, code } = await getCode();
    const response = await exchange({
      grant_type: 'authorization_code',
      code,
      client_id: clientId,
      redirect_uri: REDIRECT_URI,
      code_verifier: 'x'.repeat(64)
    });
    expect(response.status).toBe(400);
    expect((await response.json()).error).toBe('invalid_grant');
  });

  it('rejects a code presented by another client', async () => {
    const { code } = await getCode();
    const otherClient = await registerClient(auth);
    const response = await exchange({
      grant_type: 'authorization_code',
      code,
      client_id: otherClient,
      redirect_uri: REDIRECT_URI,
      code_verifier: CODE_VERIFIER
    });
    expect((await response.json()).error).toBe('invalid_grant');
  });

  it('rejects a mismatched redirect URI', async () => {
    const { clientId, code } = await getCode();
    const response = await exchange({
      grant_type: 'authorization_code',
      code,
      client_id: clientId,
      redirect_uri: 'https://client.example.test/other',
      code_verifier: CODE_VERIFIER
    });
    expect((await response.json()).error).toBe('invalid_grant');
  });

  it('refreshes tokens and keeps them bound to the client', async () => {
    const { clientId, tokens } = await obtainTokens(auth, good);
    const refreshed = await exchange({
      grant_type: 'refresh_token',
      refresh_token: tokens.refresh_token,
      client_id: clientId
    });
    expect(refreshed.status).toBe(200);
    const body = await refreshed.json();
    const info = await createSealedTokenVerifier(testSettings.sealKey).verifyAccessToken(
      body.access_token
    );
    expect(info.extra?.credentials).toEqual(good);

    const otherClient = await registerClient(auth);
    const stolen = await exchange({
      grant_type: 'refresh_token',
      refresh_token: tokens.refresh_token,
      client_id: otherClient
    });
    expect((await stolen.json()).error).toBe('invalid_grant');
  });

  it('does not accept a refresh token or a code as an access token', async () => {
    const { tokens } = await obtainTokens(auth, good);
    const { code } = await getCode();
    const verifier = createSealedTokenVerifier(testSettings.sealKey);
    await expect(verifier.verifyAccessToken(tokens.refresh_token)).rejects.toThrow();
    await expect(verifier.verifyAccessToken(code)).rejects.toThrow();
  });

  it('does not accept an access token as a refresh token', async () => {
    const { clientId, tokens } = await obtainTokens(auth, good);
    const response = await exchange({
      grant_type: 'refresh_token',
      refresh_token: tokens.access_token,
      client_id: clientId
    });
    expect((await response.json()).error).toBe('invalid_grant');
  });

  it('rejects unknown grant types', async () => {
    const response = await exchange({ grant_type: 'client_credentials' });
    expect((await response.json()).error).toBe('unsupported_grant_type');
  });
});
