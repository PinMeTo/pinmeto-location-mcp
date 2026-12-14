import { describe, expect, it, vi, afterEach } from 'vitest';
import { loadSealKey, seal, SealError, unseal } from '../src/remote/seal';

const key = loadSealKey('a-test-secret-that-is-long-enough-0123456789');

afterEach(() => {
  vi.useRealTimers();
});

describe('seal', () => {
  it('round-trips a payload and adds an expiry', () => {
    const token = seal(key, 'access', { hello: 'world' }, 60);
    const payload = unseal<{ hello: string }>(key, 'access', token);
    expect(payload.hello).toBe('world');
    expect(payload.exp).toBeGreaterThan(Date.now() / 1000);
  });

  it('does not expose the payload in the token', () => {
    const token = seal(key, 'access', { appSecret: 'super-secret-value' }, 60);
    expect(token).not.toContain('super-secret-value');
    expect(Buffer.from(token.slice(5), 'base64url').toString('latin1')).not.toContain(
      'super-secret-value'
    );
  });

  it('rejects a token of another type', () => {
    const refresh = seal(key, 'refresh', { a: 1 }, 60);
    expect(() => unseal(key, 'access', refresh)).toThrow(SealError);
  });

  it('rejects a tampered token', () => {
    const token = seal(key, 'access', { a: 1 }, 60);
    const raw = Buffer.from(token.slice(5), 'base64url');
    raw[raw.length - 1] ^= 1;
    expect(() => unseal(key, 'access', 'pmt1.' + raw.toString('base64url'))).toThrow(SealError);
  });

  it('rejects a token sealed with another key', () => {
    const other = loadSealKey('another-secret-that-is-also-long-enough-987654');
    expect(() => unseal(other, 'access', seal(key, 'access', { a: 1 }, 60))).toThrow(SealError);
  });

  it('rejects an expired token', () => {
    vi.useFakeTimers();
    const token = seal(key, 'code', { a: 1 }, 60);
    vi.advanceTimersByTime(61_000);
    expect(() => unseal(key, 'code', token)).toThrow('Expired token');
  });

  it('rejects malformed input', () => {
    expect(() => unseal(key, 'access', '')).toThrow(SealError);
    expect(() => unseal(key, 'access', 'pmt1.')).toThrow(SealError);
    expect(() => unseal(key, 'access', 'not-a-token')).toThrow(SealError);
  });

  it('refuses a missing or short secret', () => {
    expect(() => loadSealKey('')).toThrow('MCP_TOKEN_SECRET');
    expect(() => loadSealKey('short')).toThrow('MCP_TOKEN_SECRET');
  });
});
