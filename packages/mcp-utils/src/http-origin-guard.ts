import type { IncomingHttpHeaders } from 'http';

/**
 * Origin and Host checks for the MCP endpoint, which stop DNS rebinding: a web
 * page whose domain is re-pointed at this server can reach it as same-origin,
 * but its browser still sends the page's own Origin and Host.
 *
 * MCP clients that are not browsers (desktop apps, agents, gateways) send no
 * Origin, so the Origin check never applies to them.
 */
export interface HttpOriginPolicy {
  /** Origins allowed besides loopback ones; null allows any origin. */
  allowedOrigins: Set<string> | null;
  /** Host names allowed; null skips the Host check. */
  allowedHosts: Set<string> | null;
}

const LOOPBACK_HOSTNAMES = new Set(['localhost', '127.0.0.1', '[::1]']);

function parseList(name: string, value: string | undefined): string[] | '*' {
  const entries = (value ?? '').split(',').map((entry) => entry.trim()).filter(Boolean);
  if (!entries.includes('*')) return entries;
  if (entries.length > 1) throw new Error(`${name}: "*" cannot be combined with other entries`);
  return '*';
}

// scheme://authority with an optional trailing "/", and nothing the URL parser would repair.
const ORIGIN_FORM = /^https?:\/\/[^/?#@\\\s]+\/?$/i;

/**
 * The origin a value names, or null unless the value is exactly an http(s)
 * origin: scheme, host and optional port, with no credentials, path, query or
 * fragment. A trailing "/" is tolerated.
 */
function parseOrigin(value: string): string | null {
  if (!ORIGIN_FORM.test(value)) return null;
  try {
    return new URL(value).origin;
  } catch {
    return null;
  }
}

/** The host name of a Host header value, lowercased and without its port. */
function hostnameOf(host: string): string | null {
  if (/[/?#@\\\s]/.test(host)) return null;
  try {
    return new URL(`http://${host}`).hostname;
  } catch {
    return null;
  }
}

/**
 * Build the policy from comma-separated lists. `*` on its own turns a check
 * off; combined with other entries it is a configuration error. Origins are
 * exact origins (`https://app.example.com`); hosts are names without a port
 * (`mcp.example.com`). Errors name the entry by position, never by value, as
 * a mistyped entry may carry credentials.
 */
export function httpOriginPolicy(
  allowedOrigins = process.env.MCP_ALLOWED_ORIGINS,
  allowedHosts = process.env.MCP_ALLOWED_HOSTS
): HttpOriginPolicy {
  const origins = parseList('MCP_ALLOWED_ORIGINS', allowedOrigins);
  const hosts = parseList('MCP_ALLOWED_HOSTS', allowedHosts);

  let originSet: Set<string> | null = null;
  if (origins !== '*') {
    originSet = new Set();
    origins.forEach((entry, index) => {
      const origin = parseOrigin(entry);
      if (!origin) {
        throw new Error(`MCP_ALLOWED_ORIGINS: entry ${index + 1} is not an http(s) origin (scheme://host[:port] only)`);
      }
      originSet!.add(origin);
    });
  }

  let hostSet: Set<string> | null = null;
  if (hosts !== '*' && hosts.length > 0) {
    hostSet = new Set(LOOPBACK_HOSTNAMES);
    hosts.forEach((entry, index) => {
      const hostname = hostnameOf(entry);
      if (!hostname || hostname !== entry.toLowerCase()) {
        throw new Error(`MCP_ALLOWED_HOSTS: entry ${index + 1} is not a host name (leave out the scheme and port)`);
      }
      hostSet!.add(hostname);
    });
  }

  return { allowedOrigins: originSet, allowedHosts: hostSet };
}

/** Why the request is refused, or null when it may proceed. */
export function checkRequestOrigin(headers: IncomingHttpHeaders, policy: HttpOriginPolicy): string | null {
  if (policy.allowedHosts) {
    const hostname = typeof headers.host === 'string' ? hostnameOf(headers.host) : null;
    if (!hostname || !policy.allowedHosts.has(hostname)) return 'Host not allowed';
  }

  const origin = headers.origin;
  if (origin === undefined || policy.allowedOrigins === null) return null;
  // "null" (sandboxed frames, file pages) cannot be identified, so it is refused.
  const normalized = parseOrigin(origin);
  if (!normalized) return 'Origin not allowed';
  if (LOOPBACK_HOSTNAMES.has(new URL(normalized).hostname)) return null;
  return policy.allowedOrigins.has(normalized) ? null : 'Origin not allowed';
}
