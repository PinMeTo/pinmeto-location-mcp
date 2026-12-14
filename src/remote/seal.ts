import { createCipheriv, createDecipheriv, hkdfSync, randomBytes } from 'crypto';

/**
 * Stateless tokens for the remote deployment.
 *
 * Everything the authorization server hands out (client IDs, authorization
 * codes, access tokens, refresh tokens) is a JSON payload encrypted with
 * AES-256-GCM under a key derived from MCP_TOKEN_SECRET. Nothing is stored:
 * the MCP server recovers the PinMeTo credentials by decrypting the bearer
 * token. Rotating MCP_TOKEN_SECRET invalidates every token at once.
 */

export type SealType = 'client' | 'code' | 'access' | 'refresh';

const PREFIX = 'pmt1.';
const IV_BYTES = 12;
const TAG_BYTES = 16;
const MIN_SECRET_LENGTH = 32;

export class SealError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'SealError';
  }
}

export function loadSealKey(secret: string | undefined = process.env.MCP_TOKEN_SECRET): Buffer {
  const value = secret?.trim();
  if (!value || value.length < MIN_SECRET_LENGTH) {
    throw new Error(
      `MCP_TOKEN_SECRET must be set to at least ${MIN_SECRET_LENGTH} random characters ` +
        '(for example: openssl rand -base64 48).'
    );
  }
  return Buffer.from(hkdfSync('sha256', value, Buffer.alloc(0), 'pinmeto-mcp-token-v1', 32));
}

/**
 * Encrypts `payload` with an expiry. The type is bound as authenticated data,
 * so a refresh token can never be replayed as an access token (or a client ID
 * as a code) even though they share one key.
 */
export function seal(key: Buffer, type: SealType, payload: object, ttlSeconds: number): string {
  const exp = Math.floor(Date.now() / 1000) + ttlSeconds;
  const iv = randomBytes(IV_BYTES);
  const cipher = createCipheriv('aes-256-gcm', key, iv);
  cipher.setAAD(Buffer.from(type));
  const ciphertext = Buffer.concat([
    cipher.update(JSON.stringify({ ...payload, exp }), 'utf8'),
    cipher.final()
  ]);
  return PREFIX + Buffer.concat([iv, cipher.getAuthTag(), ciphertext]).toString('base64url');
}

/** Decrypts a sealed value. Throws SealError when it is malformed, tampered with, of another type, or expired. */
export function unseal<T extends object>(
  key: Buffer,
  type: SealType,
  token: string
): T & { exp: number } {
  if (typeof token !== 'string' || !token.startsWith(PREFIX)) {
    throw new SealError('Malformed token');
  }
  const raw = Buffer.from(token.slice(PREFIX.length), 'base64url');
  if (raw.length <= IV_BYTES + TAG_BYTES) {
    throw new SealError('Malformed token');
  }

  let payload: T & { exp: number };
  try {
    const decipher = createDecipheriv('aes-256-gcm', key, raw.subarray(0, IV_BYTES));
    decipher.setAAD(Buffer.from(type));
    decipher.setAuthTag(raw.subarray(IV_BYTES, IV_BYTES + TAG_BYTES));
    const plaintext = Buffer.concat([
      decipher.update(raw.subarray(IV_BYTES + TAG_BYTES)),
      decipher.final()
    ]);
    payload = JSON.parse(plaintext.toString('utf8'));
  } catch {
    throw new SealError('Invalid token');
  }

  if (typeof payload?.exp !== 'number' || payload.exp <= Math.floor(Date.now() / 1000)) {
    throw new SealError('Expired token');
  }
  return payload;
}
