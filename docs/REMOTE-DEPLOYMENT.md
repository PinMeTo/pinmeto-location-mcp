# Remote Deployment (Streamable HTTP)

The server can run as a hosted, multi-tenant MCP endpoint instead of a local stdio process. People connect by URL and sign in through an OAuth flow in their browser. Nothing is installed on their machine.

This is a first version built around a deliberately simple authorization server. Read [Limits](#limits) before exposing it to customers.

## What runs

`docker compose up` starts two services from one image:

| Service | Command | Default port | Role |
|---------|---------|--------------|------|
| `mcp` | `node build/http.js` | 3000 | The MCP server over Streamable HTTP at `/mcp`. OAuth resource server. |
| `auth` | `node build/auth-server.js` | 3001 | OAuth authorization server: client registration, the sign-in page, and the token endpoint. |

Neither service stores anything. There is no database.

## Quick start

```bash
cp .env.example .env
# put a random value in MCP_TOKEN_SECRET, for example:
openssl rand -base64 48

docker compose up --build
```

Then connect a client to `http://localhost:3000/mcp`, for example:

```bash
claude mcp add --transport http pinmeto http://localhost:3000/mcp
# or
npx @modelcontextprotocol/inspector
```

The client opens a browser page that asks for the Account ID, App ID and App Secret from [PinMeTo Account Settings](https://places.pinmeto.com/account-settings/pinmeto/api/v3).

## Configuration

| Variable | Used by | Description |
|----------|---------|-------------|
| `MCP_TOKEN_SECRET` | both | Key that encrypts every issued token. At least 32 characters. Both services must share it. |
| `MCP_PUBLIC_URL` | both | Public URL of the MCP endpoint, for example `https://mcp.example.com/mcp`. Tokens are bound to it. |
| `AUTH_ISSUER_URL` | both | Public base URL of the authorization server, for example `https://auth.example.com`. Must be https unless it is localhost. |
| `MCP_ALLOWED_HOSTS` | `mcp` | Optional, comma separated. Extra `Host` values to accept besides the host in `MCP_PUBLIC_URL`. |
| `TRUST_PROXY` | `auth` | Set to `1` behind a proxy that sets `X-Forwarded-For`, so rate limiting is per client. |
| `PORT` | both | Listen port inside the container (3000 and 3001 in compose). |

The `PINMETO_*` credential variables are not used here. Each request carries its own credentials inside its token.

### In production

- Put a TLS-terminating load balancer or reverse proxy in front of both services and set the two public URLs to the https addresses. The user's browser must reach `auth`; the MCP client must reach both.
- Both services answer `GET /healthz`.
- `mcp` is stateless and can run as several replicas. Caches (upstream token, locations, reviews) are per replica and in memory.
- The `auth` rate limiter is in memory and per replica.

## How authentication works

1. The client calls `/mcp` without a token and gets `401` with a `WWW-Authenticate` header pointing at `/.well-known/oauth-protected-resource/mcp`, which names the authorization server.
2. The client registers itself (`POST /register`, dynamic client registration) and sends the user to `/authorize` with a PKCE challenge.
3. The user types their PinMeTo API credentials. The authorization server checks them against the PinMeTo API (a token request, then one location read to confirm the Account ID).
4. The client exchanges the code at `/token` for an access token (1 hour) and a refresh token (30 days).
5. The MCP server decrypts the access token on each request and uses the credentials inside it to call PinMeTo.

The tokens are the API credentials, sealed: a JSON payload encrypted with AES-256-GCM under a key derived from `MCP_TOKEN_SECRET`. The same goes for client IDs and authorization codes, which is why no storage is needed. The token type is authenticated, so a refresh token is not accepted as an access token, and each token is bound to the MCP URL and to the client it was issued to.

## Limits

This authorization server is a stopgap until API access can be granted through a real PinMeTo login.

- **No per-token revocation.** To cut off one user, disable or rotate their API app in PinMeTo. Rotating `MCP_TOKEN_SECRET` signs everyone out.
- **Authorization codes can be replayed for 60 seconds.** Nothing records that a code was used. PKCE still requires the client's verifier.
- **Credentials are typed into a form.** There is no PinMeTo user login, SSO or 2FA in this flow. Anyone who has the three API credentials can connect.
- **`MCP_TOKEN_SECRET` protects every customer's App Secret.** Tokens held by clients contain the encrypted credentials. Treat the secret like a database of API secrets, and store it in a secret manager.

Replacing it later only touches the token verifier (`src/remote/verifier.ts`) and the issuer metadata. The tools and the HTTP endpoint do not depend on the token format.

## Local development without Docker

```bash
npm run build
npm run start:auth   # reads .env
npm run start:http   # reads .env
```
