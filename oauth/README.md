# OAuth client metadata

`client.json` is the public Client ID Metadata Document (CIMD, RFC 7591 successor
draft) that Elhadry Agent sends as its `client_id` to MCP authorization servers
that support CIMD.

The `client_id` inside the document must match the exact public URL it is fetched
from. The app reads it from:

```
https://cdn.jsdelivr.net/gh/Micoer11/Elhadry-Agent@main/oauth/client.json
```

The file is served by jsDelivr directly from this repository, so it is available
without a separate deployment. If the repository or branch changes, update both
the URL in `packages/core/src/mcp/oauth.ts` and `client_id` here.

The redirect URIs list loopback callbacks without a port because Elhadry Agent
binds an ephemeral port for each login. RFC 8252 section 7.3 requires authorization
servers to ignore the port when matching loopback redirects.
