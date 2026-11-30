# @chkp/mcp-utils

Shared utilities for Check Point MCP servers.

## Features

### Configuration-Driven MCP Server Launcher

The `launchMCPServer` function provides a configuration-driven approach to launching MCP servers, eliminating boilerplate code and making CLI options maintainable through JSON configuration files.

## Usage

### 1. Create a Server Configuration File

Create a `server-config.json` file in your server package:

```json
{
  "name": "My MCP Server",
  "description": "Description of my MCP server",
  "options": [
    {
      "flag": "--api-key <key>",
      "description": "API key for authentication",
      "env": "API_KEY",
      "type": "string"
    },
    {
      "flag": "--host <host>",
      "description": "Server host",
      "env": "SERVER_HOST",
      "default": "localhost",
      "type": "string"
    },
    {
      "flag": "--verbose",
      "description": "Enable verbose output",
      "env": "VERBOSE",
      "type": "boolean"
    }
  ]
}
```

### 2. Update Your Server's Main Function

Replace your manual CLI setup with the launcher:

```typescript
import { launchMCPServer } from '@chkp/mcp-utils';
import { join, dirname } from 'path';
import { fileURLToPath } from 'url';

// Your existing server, Settings, and pkg imports...

const main = async () => {
  await launchMCPServer(
    join(dirname(fileURLToPath(import.meta.url)), 'server-config.json'),
    { server, Settings, pkg }
  );
};

main().catch((error) => {
  console.error('Fatal error in main():', error);
  process.exit(1);
});
```

### 3. Add Dependency

Add `@chkp/mcp-utils` to your package.json:

```json
{
  "dependencies": {
    "@chkp/mcp-utils": "*"
  }
}
```

## Configuration Schema

### ServerConfig

- `name` (string): Display name for the server
- `description` (string, optional): Description shown in help text
- `options` (CliOption[]): Array of CLI options

### CliOption

- `flag` (string): Commander.js-style flag definition (e.g., `--api-key <key>`, `--verbose`)
- `description` (string): Help text for the option
- `env` (string, optional): Environment variable name to read default from
- `default` (string, optional): Default value if not provided via CLI or env
- `type` ('string' | 'boolean', optional): Option type (defaults to 'string')

## HTTP Transport

By default, servers launched with `launchMCPServer` use **stdio** transport, which is the standard mode for MCP clients like Claude Desktop and Cursor. For hosted or multi-user deployments, an **HTTP transport** (MCP Streamable HTTP) is also available.

> **Security notice before you continue:** The HTTP server has no built-in authentication and no TLS. Any client that can reach the port can establish a session, and credentials travel in cleartext. A session that sends no credentials of its own runs with the credentials the server was started with. Only use HTTP transport behind an authenticated reverse proxy (nginx, Caddy, a cloud load balancer) that terminates TLS and enforces authentication, and make sure the server's port can be reached only through that proxy. By default the server listens on all network interfaces; set `MCP_TRANSPORT_HOST=127.0.0.1` when the proxy runs on the same host. If you are running the server on the same machine as your MCP client, use the default stdio transport — it has none of these concerns.

### Starting the server in HTTP mode

```bash
MCP_TRANSPORT_TYPE=http MCP_TRANSPORT_PORT=3000 my-mcp-server
# or
my-mcp-server --transport http --transport-port 3000
```

The server exposes:
- `POST/GET/DELETE /mcp` — MCP protocol endpoint (stateless requests use POST only)
- `GET /health` — server status (active session count, version)

### Network exposure and browser requests

- `--transport-host` / `MCP_TRANSPORT_HOST` sets the address the server
  listens on, for example `127.0.0.1` to accept only local connections. By
  default it listens on all network interfaces, as hosted deployments need.
- Requests to `/mcp` that carry an `Origin` header are refused with HTTP `403`
  unless the origin is a loopback one (`localhost`, `127.0.0.1`, `[::1]`, any
  port) or is listed in `--allowed-origins` / `MCP_ALLOWED_ORIGINS`
  (comma-separated origins: scheme, host and optional port, e.g.
  `https://app.example.com`; an entry with a path, credentials, query or
  fragment fails startup; `*` on its own allows any origin).
  This stops DNS rebinding, where a web page re-points its own domain at this
  server and drives it from a visitor's browser. MCP clients that are not
  browsers (desktop apps, agents, gateways) send no `Origin` and are not
  affected.
- `--allowed-hosts` / `MCP_ALLOWED_HOSTS` (comma-separated host names without a
  port, e.g. `mcp.example.com`) additionally refuses `/mcp` requests whose
  `Host` header names any other host. Loopback names stay allowed. Behind a
  reverse proxy, list the `Host` the proxy forwards. Unset or `*` on its own:
  any `Host`. `*` combined with other entries fails startup.
- `/health` is not checked, so health probes keep working.
- If the server cannot listen (port in use, address not available), the launch
  fails instead of reporting a successful start.

HTTP request bodies are limited to **4 MiB** by default. Set
`MCP_MAX_HTTP_BODY_BYTES` to a positive integer to change the limit (for example,
`8388608` for 8 MiB). Requests exceeding it receive HTTP `413`, including requests
sent with chunked transfer encoding. The limit is enforced while reading, before
JSON parsing or session creation.
An empty value uses the default; other invalid values fail HTTP startup. To let
clients receive the rejection while uploading, the server discards up to four
times the body limit (at most 32 MiB) or waits at most one second before closing
the rejected connection.

Clients that never end their sessions (for example the Infinity Portal MCP
Gateway, which opens a new session per request and never sends `DELETE`) do not
make sessions pile up:

- A session with no request for `MCP_SESSION_IDLE_TIMEOUT_MS` milliseconds
  (default `900000`, 15 minutes) is closed and everything it held is freed. A
  session is never closed while a request to it is still uploading or being
  answered, its SSE stream is open, or one of its handlers is still running
  (even if the client has disconnected). `0` disables idle expiry.
- At most `MCP_MAX_SESSIONS` sessions (default `1000`) are kept. To admit a new
  session at the limit, the least recently active session with nothing in
  flight is closed, but only once the `initialize` has been accepted, so a
  rejected one closes nothing; a request to that session made meanwhile waits
  for the outcome. If every session is busy, the `initialize` is
  refused with HTTP `503` (`Retry-After: 1`). `0` removes the limit.

A request carrying an unknown or closed `Mcp-Session-Id` gets HTTP `404`, which
tells MCP clients to initialize again; a request that needs a session but sends
no ID gets `400`. An empty value uses the default; other invalid values fail
HTTP startup.

For both stdio and HTTP, request parameters are checked before tool-schema
validation: arrays and objects may contain at most **10,000** items/properties,
with at most **100,000** values and **64** nesting levels across the parameters.
Oversized calls to registered, enabled tools return `isError: true` with
`VALIDATION_ERROR` and record a failed telemetry event when telemetry is enabled,
without executing the tool. Unknown or disabled tools retain the SDK's usual
rejection without logging or reporting their requested names through this guard.
Other request methods receive a protocol-level invalid-parameters error.
These shared limits also cover generated tools and nested collections; individual
tool schemas may impose smaller limits.

### Stateless mode

Set `MCP_STATELESS_HTTP=true` to enable independent requests selected by the
`X-MCP-Stateless: true` request header; both are required. Clients without this
header retain their normal MCP sessions, including initialization, elicitation
and session data.
Each stateless request then:

- needs no prior `initialize` (an `initialize` is still answered, so
  stateless clients may initialize too) and gets no `Mcp-Session-Id`; an
  incoming one is ignored;
- resolves settings afresh using the normal HTTP header/operator configuration
  precedence, including operator fallback when no caller connection settings are
  supplied; callers send request-specific connection headers on every POST;
- receives one JSON response. `GET` and `DELETE` return `405`;
- leaves nothing behind: once the response is sent, its settings, API manager
  and session data are dropped, and an API manager with a `logout()` method is
  logged out.

Stateless mode needs a server factory (`createMcpServer` with
`createServerModule`); startup fails without one. It is off by default.

Stateless Quantum management API calls require a caller-owned `X-chkp-sid`.
Self-login fails with non-retryable `AUTH_FAILED` for these requests without
requiring the global `MCP_REQUIRE_SID` setting; legacy clients keep their existing
authentication behavior. The caller's management session is never logged out.

### Connecting an MCP client

Point your MCP client at `http://<host>:3000/mcp`. Example for Claude Desktop (`claude_desktop_config.json`):

```json
{
  "mcpServers": {
    "my-server": {
      "url": "http://localhost:3000/mcp"
    }
  }
}
```

## Error Reporting

One rule, and `CPMcpServer` enforces it for you:

> A failure must either be **thrown**, or already be a correctly-shaped `isError`
> result. Never return a failure as a plain value.

**You do not need to write error handling for your tools to be correct.** Every
tool is wrapped, whether you register it with `registerTool()` or the older
`tool()`. Anything you throw — an HTTP failure, a missing file, a SQLite error,
a failed subprocess, a Zod validation error, a plain `Error` — is converted into
a spec-compliant result with `isError: true` and a stable `error_code`, and
reported to telemetry as a failure. Prompts and resources are wrapped the same
way, through either method name. A handler that simply lets errors propagate is
doing the right thing:

```ts
server.tool('my_tool', 'does a thing', { id: z.string() }, async (args, extra) => {
  const resp = await runApi('POST', 'show-thing', { uid: args.id }, extra);
  return { content: [{ type: 'text', text: JSON.stringify(resp) }] };
});
```

Do **not** write this — it makes a failed call look successful, which is exactly
what the wrapper exists to prevent:

```ts
// ANTI-PATTERN: no isError, so callers and telemetry both see a success.
try {
  ...
} catch (error) {
  return { content: [{ type: 'text', text: `Error: ${error.message}` }] };
}
```

### Opting in to a better message or code

Catch only when you can add something the classifier cannot infer — the
operation's context, or a more specific code:

```ts
import { McpErrorCode, toolError, toolErrorFrom, McpToolError } from '@chkp/mcp-utils';

// Keep your context, and get a classified code for free.
catch (error) {
  return toolErrorFrom(error, 'Failed to parse rulebase');
}

// Or state the code yourself, with extra context for programmatic callers.
return toolError(McpErrorCode.OPERATION_FAILED, `Simulation failed: ${detail}`, {
  retryable: false,
  details: { task },
});

// From a client or helper, throw so every caller benefits.
throw new McpToolError(McpErrorCode.AUTH_FAILED, 'API key rejected', {
  upstreamStatus: 401,
});
```

### Error codes

`AUTH_FAILED`, `PERMISSION_DENIED`, `NOT_FOUND`, `VALIDATION_ERROR`,
`RATE_LIMITED`, `TIMEOUT`, `UPSTREAM_UNREACHABLE`, `UPSTREAM_ERROR`,
`RESOURCE_UNAVAILABLE`, `OPERATION_FAILED`, `INTERNAL`.

Codes are cause-agnostic on purpose: they describe what went wrong for the
caller, not which subsystem produced it. An error result looks like this:

```json
{
  "isError": true,
  "content": [{ "type": "text", "text": "NOT_FOUND: Could not reach your Management" }],
  "structuredContent": {
    "error_code": "NOT_FOUND",
    "error_message": "Could not reach your Management",
    "upstream_status": 404,
    "retryable": false
  }
}
```

When the upstream API explains its refusal, an `McpToolError` thrown with
`apiError` (the infra client fills it from the response body) adds `api_error`,
and `toolErrorFrom` names its warnings and errors in the text, since many agents
read only the text:

```json
{
  "isError": true,
  "content": [{ "type": "text", "text": "VALIDATION_ERROR: API request failed: 400 - Validation failed with 1 warning (warnings: Source and Destination columns are ANY, ...)" }],
  "structuredContent": {
    "error_code": "VALIDATION_ERROR",
    "error_message": "API request failed: 400 - Validation failed with 1 warning",
    "upstream_status": 400,
    "retryable": false,
    "api_error": {
      "code": "err_validation_failed",
      "warnings": [{ "message": "Source and Destination columns are ANY, ..." }]
    }
  }
}
```

Each of `warnings`, `errors` and `blocking-errors` keeps only its items'
`message`, at most 10 of them plus a `"+N more"` item. `retryable` says whether
the same request can succeed; a caller deciding whether to retry with an
override (such as `ignore-warnings`) should look at whether `errors` and
`blocking-errors` are empty, not at `retryable`.

### Spotting unflagged failures

Run a server with `CP_MCP_STRICT_ERRORS=true` to log a warning whenever a tool
returns a result that is not flagged as an error but looks like one. It is a
heuristic and never changes behaviour — it just points at handlers worth a
second look during development.

## Benefits

- **Consistent Error Reporting**: Tool failures are flagged and coded centrally, without per-package work
- **Zero Boilerplate**: Reduces main function from ~15 lines to ~5 lines
- **Configuration-Driven**: All CLI options in maintainable JSON files  
- **Environment Variable Support**: Automatic mapping of env vars to options
- **Type Safety**: TypeScript interfaces for all configuration
- **Consistent Help**: Automatic help text generation
- **Easy Maintenance**: Change options without touching code

## Migration Example

**Before:**
```typescript
const main = async () => {
  const program = new Command();
  program
    .option('--api-key <key>', 'API key')
    .option('--host <host>', 'Server host', process.env.SERVER_HOST || 'localhost')
    .option('--verbose', 'Enable verbose output', process.env.VERBOSE === 'true');
  program.parse(process.argv);
  const options = program.opts();
  Settings.setSettings(Settings.fromArgs(options));
  const transport = new StdioServerTransport();
  await server.connect(transport);
  console.error('Server running...');
};
```

**After:**
```typescript
const main = async () => {
  await launchMCPServer(
    join(dirname(fileURLToPath(import.meta.url)), 'server-config.json'),
    { server, Settings, pkg }
  );
};
```
