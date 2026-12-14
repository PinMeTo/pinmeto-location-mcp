import type { AuthorizationServerMetadata } from '@modelcontextprotocol/server';
import type { Credentials } from '../configs';
import { loadSealKey } from './seal';

/** The only scope this server knows. */
export const MCP_SCOPE = 'mcp';

export const ACCESS_TOKEN_TTL_SECONDS = 60 * 60;
export const REFRESH_TOKEN_TTL_SECONDS = 30 * 24 * 60 * 60;
export const AUTH_CODE_TTL_SECONDS = 60;
export const CLIENT_ID_TTL_SECONDS = 365 * 24 * 60 * 60;

/** Payload of sealed access and refresh tokens. */
export interface TokenPayload {
  /** PinMeTo API credentials of the tenant. */
  cr: Credentials;
  /** The MCP resource (audience) the token was issued for. */
  res: string;
  /** SHA-256 of the OAuth client ID the token was issued to. */
  cid: string;
}

/** Configuration shared by the MCP resource server and the authorization server. */
export interface RemoteSettings {
  /** Public URL of the MCP endpoint, for example https://mcp.example.com/mcp. */
  mcpUrl: URL;
  /** Public base URL of the authorization server, without a trailing slash. */
  issuer: string;
  sealKey: Buffer;
}

function requireUrl(name: string, value: string | undefined): URL {
  const trimmed = value?.trim();
  if (!trimmed) throw new Error(`Missing configuration ${name}`);
  let url: URL;
  try {
    url = new URL(trimmed);
  } catch {
    throw new Error(`${name} is not a valid URL: ${trimmed}`);
  }
  if (url.protocol !== 'https:' && url.protocol !== 'http:') {
    throw new Error(`${name} must be an http(s) URL`);
  }
  return url;
}

export function loadRemoteSettings(env: NodeJS.ProcessEnv = process.env): RemoteSettings {
  const mcpUrl = requireUrl('MCP_PUBLIC_URL', env.MCP_PUBLIC_URL);
  mcpUrl.hash = '';
  const issuerUrl = requireUrl('AUTH_ISSUER_URL', env.AUTH_ISSUER_URL);
  return {
    mcpUrl,
    issuer: issuerUrl.href.replace(/\/$/, ''),
    sealKey: loadSealKey(env.MCP_TOKEN_SECRET)
  };
}

/** Compares two resource identifiers ignoring a fragment and one trailing slash. */
export function sameResource(a: string, b: string): boolean {
  const normalize = (value: string) => value.split('#')[0].replace(/\/$/, '');
  return normalize(a) === normalize(b);
}

/** RFC 8414 metadata for the throwaway authorization server. */
export function buildAuthServerMetadata(issuer: string): AuthorizationServerMetadata {
  return {
    issuer,
    authorization_endpoint: `${issuer}/authorize`,
    token_endpoint: `${issuer}/token`,
    registration_endpoint: `${issuer}/register`,
    response_types_supported: ['code'],
    grant_types_supported: ['authorization_code', 'refresh_token'],
    code_challenge_methods_supported: ['S256'],
    token_endpoint_auth_methods_supported: ['none'],
    scopes_supported: [MCP_SCOPE],
    authorization_response_iss_parameter_supported: true
  } as AuthorizationServerMetadata;
}
