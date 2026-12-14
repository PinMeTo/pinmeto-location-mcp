import { OAuthError, OAuthErrorCode } from '@modelcontextprotocol/server';
import type { AuthInfo, OAuthTokenVerifier } from '@modelcontextprotocol/server';
import type { Credentials } from '../configs';
import { unseal } from './seal';
import { MCP_SCOPE, TokenPayload } from './settings';

/**
 * Verifies bearer tokens issued by the throwaway authorization server: an
 * access token is the tenant's PinMeTo credentials sealed under the shared
 * key, so verification is a local decrypt with no network call.
 *
 * To move to a real authorization server, replace this verifier (and the
 * issuer metadata). Nothing else in the MCP server depends on the token shape.
 */
export function createSealedTokenVerifier(sealKey: Buffer): OAuthTokenVerifier {
  return {
    async verifyAccessToken(token: string): Promise<AuthInfo> {
      let payload: TokenPayload & { exp: number };
      try {
        payload = unseal<TokenPayload>(sealKey, 'access', token);
      } catch {
        throw new OAuthError(OAuthErrorCode.InvalidToken, 'Invalid or expired access token');
      }
      return {
        token,
        clientId: payload.cid,
        scopes: [MCP_SCOPE],
        expiresAt: payload.exp,
        resource: new URL(payload.res),
        extra: { credentials: payload.cr }
      };
    }
  };
}

export function credentialsFromAuthInfo(authInfo: AuthInfo | undefined): Credentials {
  const credentials = authInfo?.extra?.credentials as Credentials | undefined;
  if (!credentials?.accountId || !credentials.appId || !credentials.appSecret) {
    throw new Error('Request reached the MCP server without verified credentials');
  }
  return credentials;
}
