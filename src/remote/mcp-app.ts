import {
  createMcpHandler,
  getOAuthProtectedResourceMetadataUrl,
  hostHeaderValidationResponse,
  oauthMetadataResponse,
  requireBearerAuth
} from '@modelcontextprotocol/server';
import type { AuthMetadataOptions } from '@modelcontextprotocol/server';
import { createMcpServer } from '../mcp_server';
import { buildAuthServerMetadata, MCP_SCOPE, RemoteSettings } from './settings';
import { createSealedTokenVerifier, credentialsFromAuthInfo } from './verifier';

// Requests authenticate with a bearer token and never with cookies, so a
// wildcard origin gives a browser-based MCP client nothing it could not already
// do with the token it holds.
const CORS_HEADERS: Record<string, string> = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Methods': 'GET, POST, DELETE, OPTIONS',
  'Access-Control-Allow-Headers':
    'Authorization, Content-Type, Accept, Mcp-Protocol-Version, Mcp-Session-Id, Mcp-Method, Mcp-Name, Last-Event-ID',
  'Access-Control-Expose-Headers': 'WWW-Authenticate, Mcp-Session-Id, Mcp-Protocol-Version',
  'Access-Control-Max-Age': '86400'
};

function withCors(response: Response): Response {
  const headers = new Headers(response.headers);
  for (const [name, value] of Object.entries(CORS_HEADERS)) headers.set(name, value);
  return new Response(response.body, {
    status: response.status,
    statusText: response.statusText,
    headers
  });
}

function json(status: number, body: unknown): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json' }
  });
}

export interface McpAppOptions {
  /** Extra Host header values to accept besides the public hostname. */
  allowedHosts?: string[];
}

/**
 * The remote MCP endpoint as a web-standard fetch handler: Streamable HTTP
 * behind OAuth bearer authentication.
 *
 * The SDK builds a fresh server per request from the factory, handing it the
 * verified token. Per-tenant state (upstream token, location cache) is looked
 * up from the tenant registry by the credentials inside that token, so the
 * endpoint itself is stateless and can run as several replicas.
 */
export function createMcpApp(settings: RemoteSettings, options: McpAppOptions = {}) {
  const { mcpUrl, issuer, sealKey } = settings;
  const mcpPath = mcpUrl.pathname.replace(/\/$/, '') || '/';
  const allowedHosts = [mcpUrl.hostname, ...(options.allowedHosts ?? [])];

  const metadataOptions: AuthMetadataOptions = {
    oauthMetadata: buildAuthServerMetadata(issuer),
    resourceServerUrl: mcpUrl,
    scopesSupported: [MCP_SCOPE],
    resourceName: 'PinMeTo Location MCP',
    serviceDocumentationUrl: new URL('https://github.com/PinMeTo/pinmeto-location-mcp#readme')
  };

  const gate = requireBearerAuth({
    verifier: createSealedTokenVerifier(sealKey),
    requiredScopes: [MCP_SCOPE],
    expectedResource: mcpUrl,
    resourceMetadataUrl: getOAuthProtectedResourceMetadataUrl(mcpUrl)
  });

  const handler = createMcpHandler(ctx => createMcpServer(credentialsFromAuthInfo(ctx.authInfo)), {
    onerror(error) {
      console.error('MCP handler error:', error.message);
    }
  });

  async function fetch(request: Request): Promise<Response> {
    const { pathname } = new URL(request.url);

    if (pathname === '/healthz') return json(200, { status: 'ok' });

    const hostRejection = hostHeaderValidationResponse(request, allowedHosts);
    if (hostRejection) return hostRejection;

    const metadata = oauthMetadataResponse(request, metadataOptions);
    if (metadata) return metadata;

    if ((pathname.replace(/\/$/, '') || '/') !== mcpPath) {
      return json(404, { error: 'not_found' });
    }

    if (request.method === 'OPTIONS') {
      return new Response(null, { status: 204, headers: CORS_HEADERS });
    }

    const auth = await gate(request);
    if (auth instanceof Response) return withCors(auth);
    return withCors(await handler.fetch(request, { authInfo: auth }));
  }

  return { fetch, close: () => handler.close() };
}
