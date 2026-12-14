import axios, { isAxiosError } from 'axios';
import { AuthError } from './errors';

/**
 * Exchanges PinMeTo API credentials for an upstream access token
 * (client_credentials grant). Throws an AuthError on any failure.
 *
 * Shared by the MCP server (every upstream call) and the remote authorization
 * server (to check credentials typed into the consent page).
 */
export async function fetchPinMeToAccessToken(
  apiBaseUrl: string,
  appId: string,
  appSecret: string
): Promise<string> {
  const tokenUrl = `${apiBaseUrl}/oauth/token`;

  const credentials = `${appId}:${appSecret}`;
  const b64Credentials = Buffer.from(credentials).toString('base64');
  const headers = {
    Authorization: `Basic ${b64Credentials}`,
    'Content-Type': 'application/x-www-form-urlencoded'
  };
  const data = new URLSearchParams({ grant_type: 'client_credentials' });

  try {
    const response = await axios.post(tokenUrl, data, {
      headers,
      timeout: 30000
    });
    const respData = response.data;
    const token = respData['access_token'];
    if (!token) {
      throw new AuthError(
        'AUTH_INVALID_CREDENTIALS',
        'No access_token in response. Check the App ID and App Secret.'
      );
    }
    return token;
  } catch (e: unknown) {
    // Re-throw AuthErrors as-is
    if (e instanceof AuthError) {
      throw e;
    }

    // Handle Axios errors with specific auth messages
    if (isAxiosError(e)) {
      const status = e.response?.status;
      if (status === 401) {
        console.error('Authentication failed: Invalid credentials (401)');
        throw new AuthError(
          'AUTH_INVALID_CREDENTIALS',
          'Invalid credentials. Verify the App ID and App Secret are correct.'
        );
      }
      if (status === 403) {
        console.error('Authentication failed: OAuth app disabled (403)');
        throw new AuthError(
          'AUTH_APP_DISABLED',
          'OAuth application is disabled or revoked. Contact PinMeTo support to re-enable.'
        );
      }
      if (status === 400) {
        console.error('Authentication failed: Bad request (400)');
        throw new AuthError(
          'BAD_REQUEST',
          'Malformed authentication request. Check OAuth configuration.'
        );
      }
      if (status === 429) {
        console.error('Authentication failed: Rate limited (429)');
        throw new AuthError('RATE_LIMITED', 'Authentication rate limited. Wait before retrying.');
      }
      // Network errors during auth
      if (!e.response) {
        const detail = e.code || e.message || 'Unknown network error';
        console.error(`Authentication failed: Network error - ${detail}`);
        throw new AuthError('NETWORK_ERROR', `Authentication failed: ${detail}`);
      }
    }

    // Fallback for unknown errors
    const errorMessage = e instanceof Error ? e.message : 'Unknown error';
    console.error(`Authentication failed: ${errorMessage}`);
    throw new AuthError('UNKNOWN_ERROR', `Authentication failed: ${errorMessage}`);
  }
}
