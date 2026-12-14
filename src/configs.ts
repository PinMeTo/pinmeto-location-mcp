export interface Configs {
  apiBaseUrl: string;
  locationsApiBaseUrl: string;
  accountId: string;
  appId: string;
  appSecret: string;
  accessToken?: string;
  accessTokenTime: number;
}

/** The PinMeTo API credentials that identify one tenant. */
export interface Credentials {
  accountId: string;
  appId: string;
  appSecret: string;
}

export function getApiUrls(): Pick<Configs, 'apiBaseUrl' | 'locationsApiBaseUrl'> {
  let apiBaseUrl = 'https://api.pinmeto.com';
  let locationsApiBaseUrl = 'https://locations.api.pinmeto.com';

  if (process.env.NODE_ENV === 'development' && process.env.PINMETO_API_URL) {
    apiBaseUrl = process.env.PINMETO_API_URL.trim().replace(/\/$/, '');
  }

  if (process.env.NODE_ENV === 'development' && process.env.PINMETO_LOCATION_API_URL) {
    locationsApiBaseUrl = process.env.PINMETO_LOCATION_API_URL.trim().replace(/\/$/, '');
  }

  return { apiBaseUrl, locationsApiBaseUrl };
}

export function getEnvCredentials(): Credentials {
  let accountId = process.env.PINMETO_ACCOUNT_ID?.trim();
  if (!accountId) {
    throw new Error('Missing configuration PINMETO_ACCOUNT_ID');
  }

  let appId = process.env.PINMETO_APP_ID?.trim();
  if (!appId) {
    throw new Error('Missing configuration PINMETO_APP_ID');
  }

  let appSecret = process.env.PINMETO_APP_SECRET?.trim() || '';
  if (!appSecret) {
    throw new Error('Missing configuration PINMETO_APP_SECRET');
  }

  return { accountId, appId, appSecret };
}

/** Builds a fresh config (empty upstream token cache) for the given credentials. */
export function buildConfigs(credentials: Credentials): Configs {
  return { ...getApiUrls(), ...credentials, accessTokenTime: 0 };
}

/** Single-tenant config from the environment (stdio). */
export function getConfigs(): Configs {
  return buildConfigs(getEnvCredentials());
}
