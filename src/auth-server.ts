#!/usr/bin/env node

import { createAuthApp } from './remote/auth-app.js';
import { portFromEnv, serve } from './remote/node-serve.js';
import { loadRemoteSettings } from './remote/settings.js';

// Throwaway OAuth authorization server for the remote MCP deployment.
const settings = loadRemoteSettings();

serve(createAuthApp(settings), {
  port: portFromEnv(3001),
  name: 'PinMeTo MCP authorization server',
  trustProxy: process.env.TRUST_PROXY === '1',
  // Each attempt on these paths can test a credential or a code.
  rateLimit: { methods: ['POST'], paths: ['/authorize', '/token'], max: 20, windowMs: 60_000 }
});

console.error(`Issuer: ${settings.issuer} (issues tokens for ${settings.mcpUrl.href})`);
