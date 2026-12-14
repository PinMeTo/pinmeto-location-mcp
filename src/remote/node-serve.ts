import { createServer } from 'http';
import type { IncomingMessage, Server } from 'http';
import { toNodeHandler } from '@modelcontextprotocol/node';

export interface RateLimit {
  /** Applies to requests with one of these methods... */
  methods: string[];
  /** ...on one of these paths. */
  paths: string[];
  max: number;
  windowMs: number;
}

export interface ServeOptions {
  port: number;
  name: string;
  rateLimit?: RateLimit;
  /**
   * Take the client address from the last X-Forwarded-For hop. Enable only
   * behind a reverse proxy that sets the header; otherwise clients can spoof it.
   */
  trustProxy?: boolean;
}

function clientAddress(req: IncomingMessage, trustProxy: boolean): string {
  if (trustProxy) {
    const forwarded = req.headers['x-forwarded-for'];
    const value = Array.isArray(forwarded) ? forwarded[forwarded.length - 1] : forwarded;
    const lastHop = value?.split(',').pop()?.trim();
    if (lastHop) return lastHop;
  }
  return req.socket.remoteAddress ?? 'unknown';
}

/** Fixed-window, in-memory limiter. Per process, which is enough to blunt credential guessing. */
function createRateLimiter({ max, windowMs }: RateLimit) {
  const hits = new Map<string, { count: number; resetAt: number }>();
  return (key: string): boolean => {
    const now = Date.now();
    if (hits.size > 10_000) {
      for (const [k, entry] of hits) if (entry.resetAt <= now) hits.delete(k);
    }
    const entry = hits.get(key);
    if (!entry || entry.resetAt <= now) {
      hits.set(key, { count: 1, resetAt: now + windowMs });
      return true;
    }
    entry.count += 1;
    return entry.count <= max;
  };
}

/** Serves a web-standard fetch handler on node:http with graceful shutdown. */
export function serve(
  app: { fetch: (request: Request) => Promise<Response>; close?: () => Promise<void> },
  options: ServeOptions
): Server {
  const nodeHandler = toNodeHandler(app, {
    onerror(error) {
      console.error(`${options.name} request failed:`, error.message);
    }
  });
  const limit = options.rateLimit;
  const allow = limit ? createRateLimiter(limit) : undefined;

  const server = createServer((req, res) => {
    if (limit && allow) {
      const path = (req.url ?? '').split('?')[0];
      if (limit.methods.includes(req.method ?? '') && limit.paths.includes(path)) {
        if (!allow(clientAddress(req, options.trustProxy ?? false))) {
          res.writeHead(429, { 'Content-Type': 'application/json', 'Retry-After': '60' });
          res.end(JSON.stringify({ error: 'too_many_requests' }));
          return;
        }
      }
    }
    void nodeHandler(req, res);
  });

  server.listen(options.port, () => {
    console.error(`${options.name} listening on port ${options.port}`);
  });

  const shutdown = () => {
    server.close(() => process.exit(0));
    void app.close?.();
    // Open SSE streams keep the server alive; don't wait on them forever.
    setTimeout(() => process.exit(0), 5000).unref();
  };
  process.once('SIGTERM', shutdown);
  process.once('SIGINT', shutdown);

  return server;
}

export function portFromEnv(fallback: number): number {
  const port = Number(process.env.PORT ?? fallback);
  if (!Number.isInteger(port) || port <= 0 || port > 65535) {
    throw new Error(`Invalid PORT: ${process.env.PORT}`);
  }
  return port;
}
