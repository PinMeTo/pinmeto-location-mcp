import { createHash, timingSafeEqual } from 'crypto';
import axios, { isAxiosError } from 'axios';
import { getApiUrls } from '../configs';
import type { Credentials } from '../configs';
import { AuthError } from '../errors';
import { fetchPinMeToAccessToken } from '../pinmeto-auth';
import { seal, unseal } from './seal';
import {
  ACCESS_TOKEN_TTL_SECONDS,
  AUTH_CODE_TTL_SECONDS,
  buildAuthServerMetadata,
  CLIENT_ID_TTL_SECONDS,
  MCP_SCOPE,
  REFRESH_TOKEN_TTL_SECONDS,
  RemoteSettings,
  sameResource,
  TokenPayload
} from './settings';

/**
 * Throwaway OAuth 2.1 authorization server for the remote MCP deployment.
 *
 * It exists so MCP clients can complete a standard authorization code + PKCE
 * flow without PinMeTo having a real OAuth login for API access yet. The
 * "login" is a form asking for the PinMeTo API credentials; after checking
 * them against the PinMeTo API they are sealed (see seal.ts) into the tokens.
 * Nothing is stored, so there is no database and no per-token revocation.
 *
 * Known limits, acceptable for a stopgap:
 * - An authorization code can be replayed within its 60 second lifetime
 *   (PKCE still requires the verifier).
 * - Tokens cannot be revoked one by one. Rotate MCP_TOKEN_SECRET to revoke
 *   all of them, or disable the API app in PinMeTo.
 */

const CREDENTIALS_HELP_URL = 'https://places.pinmeto.com/account-settings/pinmeto/api/v3';
const MAX_REDIRECT_URIS = 10;
const MAX_FIELD_LENGTH = 256;
// These end up in upstream URL paths and a Basic auth header.
const ID_PATTERN = /^[A-Za-z0-9._-]{1,128}$/;
const PKCE_CHALLENGE_PATTERN = /^[A-Za-z0-9_-]{43}$/;
const PKCE_VERIFIER_PATTERN = /^[A-Za-z0-9._~-]{43,128}$/;
const LOOPBACK_HOSTS = new Set(['localhost', '127.0.0.1', '[::1]']);
const FORBIDDEN_REDIRECT_SCHEMES = new Set([
  'javascript:',
  'data:',
  'file:',
  'vbscript:',
  'blob:',
  'about:'
]);

interface ClientPayload {
  /** Registered redirect URIs. */
  ru: string[];
  /** Client display name. */
  cn?: string;
}

interface CodePayload {
  cr: Credentials;
  /** SHA-256 of the client ID. */
  cid: string;
  /** Redirect URI used in the authorization request. */
  ru: string;
  /** PKCE code challenge (S256). */
  cc: string;
  res: string;
}

interface AuthorizeParams {
  client_id: string;
  redirect_uri: string;
  response_type: string;
  code_challenge: string;
  code_challenge_method: string;
  state: string;
  scope: string;
  resource: string;
}

const AUTHORIZE_PARAM_NAMES: (keyof AuthorizeParams)[] = [
  'client_id',
  'redirect_uri',
  'response_type',
  'code_challenge',
  'code_challenge_method',
  'state',
  'scope',
  'resource'
];

const CORS_HEADERS: Record<string, string> = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
  'Access-Control-Allow-Headers': 'Content-Type, Authorization, Mcp-Protocol-Version'
};

function sha256(value: string): string {
  return createHash('sha256').update(value).digest('base64url');
}

function json(status: number, body: unknown): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: {
      'Content-Type': 'application/json',
      'Cache-Control': 'no-store',
      Pragma: 'no-cache',
      ...CORS_HEADERS
    }
  });
}

function oauthError(status: number, error: string, description: string): Response {
  return json(status, { error, error_description: description });
}

function escapeHtml(value: string): string {
  return value
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function html(status: number, body: string): Response {
  return new Response(body, {
    status,
    headers: {
      'Content-Type': 'text/html; charset=utf-8',
      'Cache-Control': 'no-store',
      'X-Frame-Options': 'DENY',
      'X-Content-Type-Options': 'nosniff',
      'Referrer-Policy': 'no-referrer',
      // No form-action directive: Chromium applies it to the redirect that
      // follows the form post, which would block the hop back to the client.
      'Content-Security-Policy':
        "default-src 'none'; style-src 'unsafe-inline' https://fonts.googleapis.com; " +
        "font-src https://fonts.gstatic.com; frame-ancestors 'none'; base-uri 'none'"
    }
  });
}

function page(title: string, content: string): string {
  return `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="robots" content="noindex">
<title>${escapeHtml(title)}</title>
<link rel="preconnect" href="https://fonts.googleapis.com">
<link rel="stylesheet" href="https://fonts.googleapis.com/css2?family=Montserrat:wght@400;600;700&display=swap">
<style>
  * { box-sizing: border-box; }
  body { margin: 0; min-height: 100vh; display: flex; align-items: center; justify-content: center;
    padding: 24px; background: #F2F3F4; color: #000050; font-family: Montserrat, sans-serif; }
  main { width: 100%; max-width: 440px; background: #FFFFFF; border-radius: 12px; padding: 32px;
    border-top: 4px solid #FF8854; }
  h1 { margin: 0 0 8px; font-size: 22px; font-weight: 700; }
  p { margin: 0 0 20px; font-size: 14px; line-height: 1.5; color: #333333; }
  label { display: block; margin: 0 0 6px; font-size: 13px; font-weight: 600; }
  input { width: 100%; margin: 0 0 16px; padding: 10px 12px; font: inherit; font-size: 14px;
    color: #000050; border: 1px solid #BBD9FA; border-radius: 8px; background: #FFFFFF; }
  input:focus { outline: 2px solid #3399FF; outline-offset: 1px; }
  button { width: 100%; padding: 12px; font: inherit; font-size: 15px; font-weight: 600;
    color: #FFFFFF; background: #000050; border: 0; border-radius: 8px; cursor: pointer; }
  a { color: #000050; }
  .error { margin: 0 0 20px; padding: 12px; border-radius: 8px; font-size: 14px;
    color: #B04324; background: #FBE9E4; }
  .note { margin: 20px 0 0; font-size: 12px; }
</style>
</head>
<body>
<main>
${content}
</main>
</body>
</html>`;
}

function errorPage(status: number, message: string): Response {
  return html(
    status,
    page(
      'PinMeTo connection problem',
      `<h1>This connection request is not valid</h1>
<p>${escapeHtml(message)}</p>
<p>Close this window and start the connection again from your AI assistant.</p>`
    )
  );
}

function consentPage(
  params: AuthorizeParams,
  clientName: string | undefined,
  options: { error?: string; accountId?: string; appId?: string; status?: number } = {}
): Response {
  const hidden = AUTHORIZE_PARAM_NAMES.map(
    name => `<input type="hidden" name="${name}" value="${escapeHtml(params[name])}">`
  ).join('\n');
  let redirectHost = '';
  try {
    redirectHost = new URL(params.redirect_uri).host || new URL(params.redirect_uri).protocol;
  } catch {
    // validated before rendering; nothing to show
  }
  const requester = clientName
    ? `<strong>${escapeHtml(clientName)}</strong> (${escapeHtml(redirectHost)})`
    : `<strong>${escapeHtml(redirectHost)}</strong>`;

  return html(
    options.status ?? 200,
    page(
      'Connect PinMeTo',
      `<h1>Connect your PinMeTo account</h1>
<p>${requester} is asking for read-only access to your locations, insights, ratings and reviews.</p>
${options.error ? `<div class="error" role="alert">${escapeHtml(options.error)}</div>` : ''}
<form method="post" action="authorize" autocomplete="off">
${hidden}
<label for="account_id">Account ID</label>
<input id="account_id" name="account_id" required maxlength="128" autocapitalize="none" spellcheck="false" value="${escapeHtml(options.accountId ?? '')}">
<label for="app_id">App ID</label>
<input id="app_id" name="app_id" required maxlength="128" autocapitalize="none" spellcheck="false" value="${escapeHtml(options.appId ?? '')}">
<label for="app_secret">App Secret</label>
<input id="app_secret" name="app_secret" type="password" required maxlength="${MAX_FIELD_LENGTH}">
<button type="submit">Connect</button>
</form>
<p class="note">You find these API credentials in <a href="${CREDENTIALS_HELP_URL}" target="_blank" rel="noopener noreferrer">PinMeTo Account Settings</a>. Only connect assistants you trust.</p>`
    )
  );
}

function isLoopbackHttp(url: URL): boolean {
  return url.protocol === 'http:' && LOOPBACK_HOSTS.has(url.hostname);
}

/** A redirect URI must be https, loopback http, or a private-use scheme of a native app. */
function isAcceptableRedirectUri(value: unknown): value is string {
  if (typeof value !== 'string' || value.length > 2048) return false;
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    return false;
  }
  if (url.hash) return false;
  if (url.protocol === 'https:') return true;
  if (url.protocol === 'http:') return isLoopbackHttp(url);
  return !FORBIDDEN_REDIRECT_SCHEMES.has(url.protocol);
}

/**
 * Exact match, except that a loopback redirect may use any port: native
 * clients pick an ephemeral port per run (RFC 8252 section 7.3).
 */
function redirectUriMatches(registered: string, requested: string): boolean {
  if (registered === requested) return true;
  try {
    const a = new URL(registered);
    const b = new URL(requested);
    return (
      isLoopbackHttp(a) &&
      isLoopbackHttp(b) &&
      a.hostname === b.hostname &&
      a.pathname === b.pathname &&
      a.search === b.search
    );
  } catch {
    return false;
  }
}

function redirectWith(redirectUri: string, params: Record<string, string>): Response {
  const url = new URL(redirectUri);
  for (const [name, value] of Object.entries(params)) {
    if (value) url.searchParams.set(name, value);
  }
  return new Response(null, {
    status: 302,
    headers: { Location: url.href, 'Cache-Control': 'no-store' }
  });
}

async function readForm(request: Request): Promise<URLSearchParams> {
  const contentType = request.headers.get('content-type') ?? '';
  if (!contentType.toLowerCase().startsWith('application/x-www-form-urlencoded')) {
    return new URLSearchParams();
  }
  return new URLSearchParams(await request.text());
}

export function createAuthApp(settings: RemoteSettings) {
  const { issuer, sealKey } = settings;
  const resource = settings.mcpUrl.href;
  const metadata = buildAuthServerMetadata(issuer);
  // The issuer may carry a path prefix when the service sits behind a shared
  // host; routes are matched relative to it.
  const basePath = new URL(issuer).pathname.replace(/\/$/, '');

  function readAuthorizeParams(source: URLSearchParams): AuthorizeParams {
    const params = {} as AuthorizeParams;
    for (const name of AUTHORIZE_PARAM_NAMES) params[name] = source.get(name) ?? '';
    return params;
  }

  /**
   * Validates an authorization request. Problems with the client or redirect
   * URI are shown to the user (never redirected to an unverified URI); other
   * problems go back to the client as an OAuth error redirect.
   */
  function validateAuthorize(
    params: AuthorizeParams
  ): { ok: true; client: ClientPayload } | { ok: false; response: Response } {
    let client: ClientPayload;
    try {
      client = unseal<ClientPayload>(sealKey, 'client', params.client_id);
    } catch {
      return {
        ok: false,
        response: errorPage(400, 'The application asking for access is not registered here.')
      };
    }
    if (
      !params.redirect_uri ||
      !client.ru.some(registered => redirectUriMatches(registered, params.redirect_uri))
    ) {
      return {
        ok: false,
        response: errorPage(400, 'The return address does not match the registered application.')
      };
    }

    const fail = (error: string, description: string) => ({
      ok: false as const,
      response: redirectWith(params.redirect_uri, {
        error,
        error_description: description,
        state: params.state,
        iss: issuer
      })
    });

    if (params.response_type !== 'code') {
      return fail('unsupported_response_type', 'Only response_type=code is supported');
    }
    if (
      params.code_challenge_method !== 'S256' ||
      !PKCE_CHALLENGE_PATTERN.test(params.code_challenge)
    ) {
      return fail('invalid_request', 'PKCE with code_challenge_method=S256 is required');
    }
    if (params.resource && !sameResource(params.resource, resource)) {
      return fail('invalid_target', 'Unknown resource');
    }
    if (params.state.length > 1024) {
      return fail('invalid_request', 'state is too long');
    }
    return { ok: true, client };
  }

  /**
   * Checks the typed credentials against the PinMeTo API: the app credentials
   * by fetching an upstream token, the account ID by reading one location
   * with it. Returns a message for the user when they do not work.
   */
  async function checkCredentials(credentials: Credentials): Promise<string | null> {
    const { apiBaseUrl, locationsApiBaseUrl } = getApiUrls();
    let upstreamToken: string;
    try {
      upstreamToken = await fetchPinMeToAccessToken(
        apiBaseUrl,
        credentials.appId,
        credentials.appSecret
      );
    } catch (e) {
      const code = e instanceof AuthError ? e.code : 'UNKNOWN_ERROR';
      if (code === 'AUTH_INVALID_CREDENTIALS' || code === 'BAD_REQUEST') {
        return 'The App ID or App Secret is not correct.';
      }
      if (code === 'AUTH_APP_DISABLED') {
        return 'This API app is disabled. Contact PinMeTo support to enable it again.';
      }
      if (code === 'RATE_LIMITED') {
        return 'Too many attempts. Wait a minute and try again.';
      }
      return 'PinMeTo could not be reached. Try again in a moment.';
    }

    try {
      await axios.get(
        `${locationsApiBaseUrl}/v4/${encodeURIComponent(credentials.accountId)}/locations?pagesize=1`,
        {
          headers: { Authorization: `Bearer ${upstreamToken}`, 'Content-Type': 'application/json' },
          timeout: 30000
        }
      );
      return null;
    } catch (e) {
      const status = isAxiosError(e) ? e.response?.status : undefined;
      if (status === 401 || status === 403 || status === 404) {
        return 'The Account ID does not match these API credentials.';
      }
      if (status === 429) return 'Too many attempts. Wait a minute and try again.';
      return 'PinMeTo could not be reached. Try again in a moment.';
    }
  }

  async function handleRegister(request: Request): Promise<Response> {
    let body: any;
    try {
      body = await request.json();
    } catch {
      return oauthError(400, 'invalid_client_metadata', 'Body must be JSON');
    }
    const redirectUris = body?.redirect_uris;
    if (
      !Array.isArray(redirectUris) ||
      redirectUris.length === 0 ||
      redirectUris.length > MAX_REDIRECT_URIS ||
      !redirectUris.every(isAcceptableRedirectUri)
    ) {
      return oauthError(
        400,
        'invalid_redirect_uri',
        'redirect_uris must be https URLs, loopback http URLs, or private-use scheme URIs'
      );
    }
    const clientName =
      typeof body.client_name === 'string' ? body.client_name.slice(0, 80) : undefined;

    // Stateless registration: the client ID is the registration itself.
    const clientId = seal(
      sealKey,
      'client',
      { ru: redirectUris, cn: clientName } satisfies ClientPayload,
      CLIENT_ID_TTL_SECONDS
    );
    const now = Math.floor(Date.now() / 1000);
    return json(201, {
      client_id: clientId,
      client_id_issued_at: now,
      client_name: clientName,
      redirect_uris: redirectUris,
      grant_types: ['authorization_code', 'refresh_token'],
      response_types: ['code'],
      token_endpoint_auth_method: 'none',
      scope: MCP_SCOPE
    });
  }

  function handleAuthorizeGet(url: URL): Response {
    const params = readAuthorizeParams(url.searchParams);
    const validation = validateAuthorize(params);
    if (!validation.ok) return validation.response;
    return consentPage(params, validation.client.cn);
  }

  async function handleAuthorizePost(request: Request): Promise<Response> {
    const form = await readForm(request);
    const params = readAuthorizeParams(form);
    const validation = validateAuthorize(params);
    if (!validation.ok) return validation.response;

    const credentials: Credentials = {
      accountId: (form.get('account_id') ?? '').trim(),
      appId: (form.get('app_id') ?? '').trim(),
      appSecret: (form.get('app_secret') ?? '').trim()
    };
    const retry = (error: string, status: number) =>
      consentPage(params, validation.client.cn, {
        error,
        status,
        accountId: credentials.accountId,
        appId: credentials.appId
      });

    if (
      !ID_PATTERN.test(credentials.accountId) ||
      !ID_PATTERN.test(credentials.appId) ||
      !credentials.appSecret ||
      credentials.appSecret.length > MAX_FIELD_LENGTH
    ) {
      return retry('Fill in Account ID, App ID and App Secret exactly as shown in PinMeTo.', 400);
    }

    const problem = await checkCredentials(credentials);
    if (problem) {
      console.error(`Authorization refused for account ${credentials.accountId}: ${problem}`);
      return retry(problem, 401);
    }

    const code = seal(
      sealKey,
      'code',
      {
        cr: credentials,
        cid: sha256(params.client_id),
        ru: params.redirect_uri,
        cc: params.code_challenge,
        res: resource
      } satisfies CodePayload,
      AUTH_CODE_TTL_SECONDS
    );
    console.error(`Authorization granted for account ${credentials.accountId}`);
    return redirectWith(params.redirect_uri, { code, state: params.state, iss: issuer });
  }

  function issueTokens(payload: TokenPayload): Response {
    return json(200, {
      access_token: seal(sealKey, 'access', payload, ACCESS_TOKEN_TTL_SECONDS),
      token_type: 'Bearer',
      expires_in: ACCESS_TOKEN_TTL_SECONDS,
      refresh_token: seal(sealKey, 'refresh', payload, REFRESH_TOKEN_TTL_SECONDS),
      scope: MCP_SCOPE
    });
  }

  async function handleToken(request: Request): Promise<Response> {
    const form = await readForm(request);
    const grantType = form.get('grant_type');
    const clientId = form.get('client_id') ?? '';
    const requestedResource = form.get('resource');
    if (requestedResource && !sameResource(requestedResource, resource)) {
      return oauthError(400, 'invalid_target', 'Unknown resource');
    }

    if (grantType === 'authorization_code') {
      const verifier = form.get('code_verifier') ?? '';
      let code: CodePayload;
      try {
        code = unseal<CodePayload>(sealKey, 'code', form.get('code') ?? '');
      } catch {
        return oauthError(400, 'invalid_grant', 'Invalid or expired authorization code');
      }
      if (!clientId || sha256(clientId) !== code.cid) {
        return oauthError(400, 'invalid_grant', 'Code was issued to another client');
      }
      if (form.get('redirect_uri') !== code.ru) {
        return oauthError(400, 'invalid_grant', 'redirect_uri does not match');
      }
      if (!PKCE_VERIFIER_PATTERN.test(verifier)) {
        return oauthError(400, 'invalid_grant', 'Invalid code_verifier');
      }
      const expected = Buffer.from(code.cc);
      const actual = Buffer.from(sha256(verifier));
      if (expected.length !== actual.length || !timingSafeEqual(expected, actual)) {
        return oauthError(400, 'invalid_grant', 'Invalid code_verifier');
      }
      return issueTokens({ cr: code.cr, res: code.res, cid: code.cid });
    }

    if (grantType === 'refresh_token') {
      let refresh: TokenPayload;
      try {
        refresh = unseal<TokenPayload>(sealKey, 'refresh', form.get('refresh_token') ?? '');
      } catch {
        return oauthError(400, 'invalid_grant', 'Invalid or expired refresh token');
      }
      if (!clientId || sha256(clientId) !== refresh.cid) {
        return oauthError(400, 'invalid_grant', 'Refresh token was issued to another client');
      }
      return issueTokens({ cr: refresh.cr, res: refresh.res, cid: refresh.cid });
    }

    return oauthError(400, 'unsupported_grant_type', 'Unsupported grant_type');
  }

  async function fetch(request: Request): Promise<Response> {
    const url = new URL(request.url);
    const { method } = request;
    let path = url.pathname;

    if (path === '/healthz') return json(200, { status: 'ok' });

    // RFC 8414 puts the well-known segment in front of an issuer path.
    if (
      path === `/.well-known/oauth-authorization-server${basePath}` ||
      path === `${basePath}/.well-known/oauth-authorization-server`
    ) {
      if (method === 'OPTIONS') return new Response(null, { status: 204, headers: CORS_HEADERS });
      if (method !== 'GET') return oauthError(405, 'invalid_request', 'Method not allowed');
      return new Response(JSON.stringify(metadata), {
        status: 200,
        headers: {
          'Content-Type': 'application/json',
          'Cache-Control': 'public, max-age=3600',
          ...CORS_HEADERS
        }
      });
    }

    if (basePath && path.startsWith(`${basePath}/`)) path = path.slice(basePath.length);

    try {
      if (path === '/register') {
        if (method === 'OPTIONS') return new Response(null, { status: 204, headers: CORS_HEADERS });
        if (method === 'POST') return await handleRegister(request);
        return oauthError(405, 'invalid_request', 'Method not allowed');
      }
      if (path === '/token') {
        if (method === 'OPTIONS') return new Response(null, { status: 204, headers: CORS_HEADERS });
        if (method === 'POST') return await handleToken(request);
        return oauthError(405, 'invalid_request', 'Method not allowed');
      }
      if (path === '/authorize') {
        if (method === 'GET') return handleAuthorizeGet(url);
        if (method === 'POST') return await handleAuthorizePost(request);
        return errorPage(405, 'Method not allowed.');
      }
    } catch (e) {
      console.error('Authorization server error:', e instanceof Error ? e.message : e);
      return oauthError(500, 'server_error', 'Internal error');
    }

    return json(404, { error: 'not_found' });
  }

  return { fetch };
}
