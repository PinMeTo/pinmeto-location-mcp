#!/usr/bin/env node

import { createMcpApp } from './remote/mcp-app.js';
import { portFromEnv, serve } from './remote/node-serve.js';
import { loadRemoteSettings } from './remote/settings.js';

// Remote entrypoint: the MCP server over Streamable HTTP, behind OAuth.
// The stdio entrypoint (index.ts) is unaffected.
const settings = loadRemoteSettings();
const allowedHosts = (process.env.MCP_ALLOWED_HOSTS ?? '')
  .split(',')
  .map(host => host.trim())
  .filter(Boolean);

serve(createMcpApp(settings, { allowedHosts }), {
  port: portFromEnv(3000),
  name: 'PinMeTo MCP (Streamable HTTP)'
});

console.error(`MCP endpoint: ${settings.mcpUrl.href} (authorization server: ${settings.issuer})`);
