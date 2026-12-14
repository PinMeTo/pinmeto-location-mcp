import { createHash } from 'crypto';
import { LocationCache } from './cache/location-cache';
import { buildConfigs, Configs, Credentials } from './configs';

/**
 * State that must outlive a single MCP server instance when serving over
 * HTTP: the remote entrypoint builds a fresh server per request, so the
 * upstream access token (cached on `configs`) and the location cache live here.
 */
export interface Tenant {
  configs: Configs;
  locationCache: LocationCache;
  lastUsed: number;
}

const TENANT_IDLE_MS = 30 * 60 * 1000;
const MAX_TENANTS = 500;

const tenants = new Map<string, Tenant>();

/**
 * The key includes a hash of the secret, so a caller presenting the right
 * account and app ID with a wrong secret gets its own entry and can never
 * reuse another caller's cached upstream token or locations.
 */
function tenantKey({ accountId, appId, appSecret }: Credentials): string {
  const secretHash = createHash('sha256').update(appSecret).digest('hex');
  return `${accountId}:${appId}:${secretHash}`;
}

function evict(now: number) {
  for (const [key, tenant] of tenants) {
    if (now - tenant.lastUsed > TENANT_IDLE_MS) tenants.delete(key);
  }
  // Map iteration is insertion order and getTenant re-inserts on use, so the
  // first keys are the least recently used.
  while (tenants.size >= MAX_TENANTS) {
    const oldest = tenants.keys().next().value;
    if (oldest === undefined) break;
    tenants.delete(oldest);
  }
}

export function getTenant(credentials: Credentials): Tenant {
  const key = tenantKey(credentials);
  const now = Date.now();
  let tenant = tenants.get(key);
  if (tenant) {
    tenants.delete(key);
  } else {
    evict(now);
    tenant = {
      configs: buildConfigs(credentials),
      // Servers always fetch through getLocationsWithFetcher() with their own
      // request context; the default fetcher is never the one that runs.
      locationCache: new LocationCache(
        async () => [
          [],
          false,
          {
            code: 'UNKNOWN_ERROR',
            message: 'Location fetch requires a request context.',
            retryable: false
          }
        ],
        5
      ),
      lastUsed: now
    };
  }
  tenant.lastUsed = now;
  tenants.set(key, tenant);
  return tenant;
}

/** Test hook. */
export function clearTenants() {
  tenants.clear();
}
