---
"@pinmeto/pinmeto-location-mcp": minor
---

Add a remote deployment: the server can now run over Streamable HTTP as a hosted, multi-tenant endpoint with OAuth sign-in. `docker compose up` starts the MCP server (`build/http.js`) and a small stateless authorization server (`build/auth-server.js`) where people connect with their PinMeTo API credentials. The stdio server and the `.mcpb` are unchanged. See `docs/REMOTE-DEPLOYMENT.md`.
