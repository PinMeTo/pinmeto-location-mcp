import { beforeEach, describe, expect, it, vi } from 'vitest';
import axios from 'axios';
import { Client } from '@modelcontextprotocol/client';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/client';
import { createMcpApp } from '../src/remote/mcp-app';
import { seal } from '../src/remote/seal';
import type { TokenPayload } from '../src/remote/settings';
import { clearTenants } from '../src/tenants';
import { testSettings } from './remote-helpers';

const tenantA = { accountId: 'acct_a', appId: 'app_a', appSecret: 'secret_a' };
const tenantB = { accountId: 'acct_b', appId: 'app_b', appSecret: 'secret_b' };

vi.mock('axios', async importOriginal => {
  const actual = (await importOriginal()) as any;
  return {
    default: {
      post: vi.fn(async (_url: string, _data: unknown, { headers }: any) => {
        const [appId] = Buffer.from(headers.Authorization.slice(6), 'base64').toString().split(':');
        return { data: { access_token: `upstream-${appId}` } };
      }),
      get: vi.fn(async (url: string, { headers }: any) => {
        const account = /\/v4\/([^/]+)\/locations/.exec(url)?.[1];
        const expected = account === 'acct_a' ? 'upstream-app_a' : 'upstream-app_b';
        if (headers.Authorization !== `Bearer ${expected}`) {
          throw Object.assign(new Error('Unauthorized'), {
            isAxiosError: true,
            response: { status: 401 }
          });
        }
        return {
          data: { data: [{ storeId: `${account}-store`, name: `Store of ${account}` }], paging: {} }
        };
      })
    },
    isAxiosError: actual.isAxiosError
  };
});

const app = createMcpApp(testSettings);
const mcpUrl = testSettings.mcpUrl.href;

function accessToken(credentials: typeof tenantA, overrides: Partial<TokenPayload> = {}) {
  return seal(
    testSettings.sealKey,
    'access',
    { cr: credentials, res: mcpUrl, cid: 'client', ...overrides },
    3600
  );
}

function request(url: string, init: RequestInit = {}) {
  const headers = new Headers(init.headers);
  if (!headers.has('host')) headers.set('host', new URL(url).host);
  return new Request(url, { ...init, headers });
}

async function connect(token: string) {
  const client = new Client({ name: 'test-client', version: '1.0.0' });
  await client.connect(
    new StreamableHTTPClientTransport(new URL(mcpUrl), {
      requestInit: { headers: { Authorization: `Bearer ${token}` } },
      fetch: (input, init) => app.fetch(request(String(input), init as RequestInit))
    })
  );
  return client;
}

const initializeBody = JSON.stringify({
  jsonrpc: '2.0',
  id: 1,
  method: 'initialize',
  params: {
    protocolVersion: '2025-06-18',
    capabilities: {},
    clientInfo: { name: 'raw', version: '1' }
  }
});
const jsonHeaders = {
  'Content-Type': 'application/json',
  Accept: 'application/json, text/event-stream'
};

beforeEach(() => {
  clearTenants();
  vi.mocked(axios.post).mockClear();
  vi.mocked(axios.get).mockClear();
});

describe('remote MCP endpoint: authentication', () => {
  it('challenges unauthenticated requests with the resource metadata URL', async () => {
    const response = await app.fetch(
      request(mcpUrl, { method: 'POST', headers: jsonHeaders, body: initializeBody })
    );
    expect(response.status).toBe(401);
    const challenge = response.headers.get('www-authenticate')!;
    expect(challenge).toContain('Bearer');
    expect(challenge).toContain(
      'resource_metadata="https://mcp.example.test/.well-known/oauth-protected-resource/mcp"'
    );
  });

  it('serves protected resource metadata that points at the authorization server', async () => {
    const response = await app.fetch(
      request('https://mcp.example.test/.well-known/oauth-protected-resource/mcp')
    );
    expect(response.status).toBe(200);
    const body = await response.json();
    expect(body.resource).toBe(mcpUrl);
    expect(body.authorization_servers.map((s: string) => s.replace(/\/$/, ''))).toEqual([
      testSettings.issuer
    ]);
  });

  it.each([
    ['garbage', 'not-a-token'],
    [
      'a refresh token',
      seal(testSettings.sealKey, 'refresh', { cr: tenantA, res: mcpUrl, cid: 'c' }, 60)
    ],
    [
      'a token for another resource',
      accessToken(tenantA, { res: 'https://other.example.test/mcp' })
    ]
  ])('rejects %s', async (_name, token) => {
    const response = await app.fetch(
      request(mcpUrl, {
        method: 'POST',
        headers: { ...jsonHeaders, Authorization: `Bearer ${token}` },
        body: initializeBody
      })
    );
    expect(response.status).toBe(401);
  });

  it('rejects an expired token', async () => {
    const expired = seal(
      testSettings.sealKey,
      'access',
      { cr: tenantA, res: mcpUrl, cid: 'c' },
      -10
    );
    const response = await app.fetch(
      request(mcpUrl, {
        method: 'POST',
        headers: { ...jsonHeaders, Authorization: `Bearer ${expired}` },
        body: initializeBody
      })
    );
    expect(response.status).toBe(401);
  });

  it('rejects an unexpected Host header', async () => {
    const response = await app.fetch(
      request(mcpUrl, {
        method: 'POST',
        headers: { ...jsonHeaders, host: 'evil.example.test' },
        body: initializeBody
      })
    );
    expect(response.status).toBe(403);
  });

  it('answers the health check without authentication or host validation', async () => {
    const response = await app.fetch(new Request('http://127.0.0.1:3000/healthz'));
    expect(response.status).toBe(200);
  });

  it('returns 404 outside the MCP path', async () => {
    const response = await app.fetch(request('https://mcp.example.test/other'));
    expect(response.status).toBe(404);
  });
});

describe('remote MCP endpoint: serving', () => {
  it('lists the tools for an authenticated client', async () => {
    const client = await connect(accessToken(tenantA));
    const { tools } = await client.listTools();
    expect(tools.map(tool => tool.name)).toContain('pinmeto_get_locations');
    expect(tools).toHaveLength(12);
    await client.close();
  });

  it('calls PinMeTo with the credentials inside the token', async () => {
    const client = await connect(accessToken(tenantA));
    const result = await client.callTool({ name: 'pinmeto_get_locations', arguments: {} });
    expect(result.isError).toBeFalsy();
    expect(JSON.stringify(result.content)).toContain('acct_a-store');
    await client.close();
  });

  it('keeps tenants apart and reuses each tenant state across requests', async () => {
    const a = await connect(accessToken(tenantA));
    const b = await connect(accessToken(tenantB));

    const fromA = await a.callTool({ name: 'pinmeto_get_locations', arguments: {} });
    const fromB = await b.callTool({ name: 'pinmeto_get_locations', arguments: {} });
    expect(JSON.stringify(fromA.content)).toContain('acct_a-store');
    expect(JSON.stringify(fromA.content)).not.toContain('acct_b-store');
    expect(JSON.stringify(fromB.content)).toContain('acct_b-store');
    expect(JSON.stringify(fromB.content)).not.toContain('acct_a-store');

    // Every HTTP request builds a new server; the upstream token and the
    // location cache must still be fetched once per tenant, not per request.
    await a.callTool({ name: 'pinmeto_get_locations', arguments: {} });
    expect(axios.post).toHaveBeenCalledTimes(2);
    expect(axios.get).toHaveBeenCalledTimes(2);

    await a.close();
    await b.close();
  });

  it('does not share state between the same app ID with different secrets', async () => {
    const a = await connect(accessToken(tenantA));
    await a.callTool({ name: 'pinmeto_get_locations', arguments: {} });
    const imposter = await connect(accessToken({ ...tenantA, appSecret: 'guess' }));
    await imposter.callTool({ name: 'pinmeto_get_locations', arguments: {} });
    // The imposter did not reuse tenant A's cached upstream token or locations.
    expect(axios.post).toHaveBeenCalledTimes(2);
    expect(axios.get).toHaveBeenCalledTimes(2);
    await a.close();
    await imposter.close();
  });
});
