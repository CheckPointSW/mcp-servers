# Check Point Mobile Security MCP

Query your Check Point Mobile Security dashboard from your MCP client. All tools are read-only; the Mobile Security backend enforces what your API key's role may read.

## What is MCP?

The Model Context Protocol (MCP) lets AI clients discover and call tools. This server connects them to the Mobile Security External API using your Infinity Portal API key or, when hosted behind the Infinity Portal MCP Gateway, your portal token.

## Why MCP for Mobile Security?

Use natural-language requests to inspect devices, risk, alerts, policies and audit events without opening the dashboard. Results are compact and paginated so they fit the model's context.

## Features

- **Device visibility**: List devices and their statuses, and inspect one device by ID.
- **Groups and policies**: List groups and policies, see the groups a policy applies to, and read a policy's configuration.
- **Alerts**: List alerts and active alerts, and read alert history and active-alert aggregations.
- **Audit logs**: List dashboard administrative audit events.
- **App analysis and CVE exposure**: Look up an app by hash, and list OS versions, CVEs and affected devices.
- **Tenant settings**: Read the email, SMS, privacy and privileged-access settings as readable text.

## Example Use Cases

### Device Inventory
"List the devices of user alice@example.com."

Returns matching devices with risk and status.

### Alert Triage
"Show the critical active alerts from the last 24 hours, grouped by device."

Retrieves active alerts and aggregations to help prioritize.

### Policy Review
"Which groups use the Default Policy, and what is its configuration?"

Returns the associated groups and the policy configuration.

### Vulnerability Exposure
"Which OS versions in my fleet are exposed to CVEs, and which devices run them?"

Lists affected OS versions, their CVEs and devices.

## Configuration

Create the API key first:

1. In Infinity Portal go to **Global Settings > API Keys** and create a new **account** key (user-level keys are not supported).
2. Select the service **Mobile Security** and a role with the access you need. The role decides which data the tools can read; a 403 means the key's role lacks permission.
3. Copy the **Client ID** and **Secret Key** before closing the dialog. The Secret Key is shown only once.

| Setting | Environment variable | CLI flag | Default |
|---|---|---|---|
| Infinity Portal Client ID | `MOBILE_CLIENT_ID` | `--client-id` | Unset |
| Infinity Portal Secret Key | `MOBILE_SECRET_KEY` | `--secret-key` | Unset |
| Infinity Portal account region | `MOBILE_REGION` | `--region` | Unset (required) |
| Portal token (hosted use) | `CLOUD_INFRA_TOKEN` | `--cloud-infra-token` | Unset |

- **Region:** Set `MOBILE_REGION` to the region of the Infinity Portal account the key was created in. It is required with the Client ID and Secret Key and has no default. Use a name or a code, case-insensitive, for example `Europe` or `EU`:

  | Region | Name | Code |
  |---|---|---|
  | Europe | `Europe` | `EU` |
  | United States | `United States` | `US` |
  | Australia | `Australia` | `AU` |
  | Canada | `Canada` | `CA` |
  | United Kingdom | `United Kingdom` | `UK` |
  | India | `India` | `IN` |
  | UAE | `UAE` | `AE` |

  IN and AE are not available yet. A call in those regions that fails with a network error or a 404, 502 or 503 reports that Mobile Security is not yet available there.
- **Gateway URL:** `MOBILE_REGION` also accepts a full gateway URL (`https://...`) for a region that is not in the list, when instructed by Check Point. It must use HTTPS under `checkpoint.com` because your token is sent to that host. A URL is accepted from the launch environment or arguments only, not from a request header.
- **Authentication:** The server exchanges the Client ID and Secret Key for a bearer token with `POST {gateway}/auth/external`, caches it and refreshes it when it expires. It sends the token as `Authorization: Bearer` to `{gateway}/app/SBM/external_api/...`.
- **Hosted token:** Behind the Infinity Portal MCP Gateway, the caller's portal token is forwarded on each tool call as `CLOUD-INFRA-TOKEN` and sent unchanged. It takes precedence over configured keys and is not refreshed by this server. A region is still required: in Check Point hosting it comes from the pod's own gateway (including STG), otherwise from `MOBILE_REGION`. If the pod's gateway is not a known Infinity Portal gateway, calls fail with a "region required" error rather than using another region.

## Client Configuration

### Prerequisites

- Node.js 20 or later; check your installation with `node --version`.
- An MCP client. Configuration examples below cover Claude Desktop, VS Code, Cursor and Windsurf.
- An Infinity Portal account API key for Mobile Security (see [Configuration](#configuration)). Hosted clients can use the portal token supplied by their platform.

Replace `VERSION` in the examples with the published package version approved for your environment. Store credentials in your client configuration or credential store; keep them out of the conversation and source control.

### Claude Desktop

Open **Settings → Developer → Edit Config**, as described in the [local MCP setup guide](https://modelcontextprotocol.io/docs/develop/connect-local-servers). The configuration file is:

| Operating system | File |
|---|---|
| macOS | `~/Library/Application Support/Claude/claude_desktop_config.json` |
| Windows | `%APPDATA%\Claude\claude_desktop_config.json` |

Merge the following server entry into your existing `mcpServers` object, preserving other servers:

```json
{
  "mcpServers": {
    "mobile-security": {
      "command": "npx",
      "args": ["-y", "@chkp/mobile-security-mcp@VERSION"],
      "env": {
        "MOBILE_CLIENT_ID": "YOUR_CLIENT_ID",
        "MOBILE_SECRET_KEY": "YOUR_SECRET_KEY",
        "MOBILE_REGION": "EU"
      }
    }
  }
}
```

Save the file, fully quit and reopen Claude Desktop, then ask **"List my Mobile Security devices."** to verify the connection.

### VS Code

Merge the `inputs` entries and server entry below into your workspace's `.vscode/mcp.json`, preserving existing inputs and servers. VS Code prompts for the credentials instead of storing them in the workspace file.

```json
{
  "inputs": [
    { "type": "promptString", "id": "mobile-client-id", "description": "Mobile Security Client ID", "password": true },
    { "type": "promptString", "id": "mobile-secret-key", "description": "Mobile Security Secret Key", "password": true }
  ],
  "servers": {
    "mobile-security": {
      "type": "stdio",
      "command": "npx",
      "args": ["-y", "@chkp/mobile-security-mcp@VERSION"],
      "env": {
        "MOBILE_CLIENT_ID": "${input:mobile-client-id}",
        "MOBILE_SECRET_KEY": "${input:mobile-secret-key}",
        "MOBILE_REGION": "EU"
      }
    }
  }
}
```

### Cursor

Merge the Claude Desktop `mcpServers` entry into your personal `~/.cursor/mcp.json`, then restart Cursor. See [Cursor's MCP setup](https://cursor.com/docs/mcp). Keep credential-bearing configuration out of project source control.

### Windsurf

Open the MCP configuration through Windsurf's MCP settings and merge the same `mcpServers` entry, with your credentials and selected package version. Save and reconnect the server.

## Available Tools

All tools are read-only. List tools are paginated (`limit` default 20, max 100, `offset`) and return `{ total, limit, offset, hasMore, items }`. Output is capped at about 25k characters.

| Area | Tools |
|---|---|
| Devices | `list_devices`, `get_device`, `list_device_statuses`, `get_device_status` |
| Groups | `list_groups`, `get_group` |
| Policies | `list_policies`, `get_policy`, `get_policy_associated_groups`, `get_policy_configuration` |
| Settings | `get_email_settings`, `get_sms_settings`, `get_privacy_settings`, `get_privileged_settings` |
| Audit | `list_audit_logs` |
| Alerts | `list_alerts`, `list_active_alerts`, `get_alert_history_aggregation`, `get_active_alerts_aggregation` |
| Apps | `get_app_analysis` |
| CVE | `list_cve_os_versions`, `list_cves`, `list_cve_devices` |

Settings tools and `get_policy_configuration` return readable text: HTML entities are decoded in every string (so placeholders such as `<Download Link PLACEHOLDER>` appear as written), and the HTML email template is returned as plain text in `email_body_text` (tags removed, link targets kept in parentheses, `{{...}}` placeholders kept).

Deliberately not exposed: every write (POST/PATCH/DELETE), MDM and connector settings, registration details and mark-email-sent. Any write tool added later must state in its description that it modifies data, and the user must always be asked to confirm before it runs.

## HTTP Transport

Stdio is the default. Shared HTTP access must use an authenticated TLS gateway or reverse proxy; the local HTTP server provides neither. Keep its port private: any client reaching it can establish a session. By default the server listens on all network interfaces; set `MCP_TRANSPORT_HOST=127.0.0.1` when the proxy runs on the same host.

From `packages/mobile-security` after a [source build](#development):

```bash
MCP_TRANSPORT_TYPE=http MCP_TRANSPORT_PORT=3000 node dist/index.js
# Equivalent CLI form:
node dist/index.js --transport http --transport-port 3000
```

Connect clients to the proxy's `/mcp` endpoint. A session is built from its own request headers; a request without credentials fails rather than using the operator's environment.

| Header | Source and behavior |
|---|---|
| `MOBILE-CLIENT-ID` | Caller API client ID, paired with the caller's secret key. |
| `MOBILE-SECRET-KEY` | Caller secret key. |
| `CLOUD-INFRA-TOKEN` | Caller portal token forwarded by the host; takes precedence over API keys. |
| `MOBILE-REGION` | Caller region name or code (not a URL); falls back to the operator's region. |

In Check Point hosting the pod's gateway (`CLOUDINFRA_HOST`) selects the region when none is set.

## Development

Prerequisites: Node.js 20+ and npm. From the repository root:

```bash
npm ci
npm run build --workspace @chkp/mcp-utils
npm run build --workspace @chkp/quantum-infra
npm run build --workspace @chkp/mobile-security-mcp
npm run lint --workspace @chkp/mobile-security-mcp
npm test --workspace @chkp/mobile-security-mcp
```

For a local client, keep its credential `env` block and replace the launch command with `"command": "node"` and `"args": ["/absolute/path/to/mcp-servers/packages/mobile-security/dist/index.js"]`. Rebuild and reconnect after changes.

## ⚠️ Security Notice

1. **Credentials stay in the server's authentication path.** The Secret Key and portal tokens configured outside the conversation are not returned as tool results. Never paste them into a chat.
2. **Use only trusted MCP clients.** Do not expose the HTTP port without authenticated TLS access. Use a key whose role grants only the access you need.
3. **Tool results are exposed to the model.** Device, user and alert details may be sensitive. Use clients and model providers approved for that data.

## 📊 Telemetry and Privacy

Telemetry is enabled by default.

**Anonymous Usage Statistics:** Check Point collects anonymous usage statistics to improve this MCP server. Only tool usage patterns and anonymous identifiers are collected—no credentials, policies, or sensitive data.

**Opt-Out:** Set `TELEMETRY_DISABLED=true` environment variable or use the `--no-telemetry` flag to disable telemetry collection.
