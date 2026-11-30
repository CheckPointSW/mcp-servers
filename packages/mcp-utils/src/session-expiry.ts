import type { ServerResponse } from 'http';

export const DEFAULT_SESSION_IDLE_TIMEOUT_MS = 15 * 60 * 1000;
export const DEFAULT_MAX_SESSIONS = 1000;

function nonNegativeIntegerEnv(name: string, value: string | undefined, fallback: number): number {
  if (value === undefined || value === '') return fallback;
  const parsed = Number(value);
  if (!/^\d+$/.test(value) || !Number.isSafeInteger(parsed)) {
    throw new Error(`${name} must be a non-negative safe integer`);
  }
  return parsed;
}

/** Idle time after which an HTTP session is closed; 0 disables expiry. */
export function sessionIdleTimeoutMs(value = process.env.MCP_SESSION_IDLE_TIMEOUT_MS): number {
  return nonNegativeIntegerEnv('MCP_SESSION_IDLE_TIMEOUT_MS', value, DEFAULT_SESSION_IDLE_TIMEOUT_MS);
}

/** Most HTTP sessions kept at once; 0 means no limit. */
export function maxHttpSessions(value = process.env.MCP_MAX_SESSIONS): number {
  return nonNegativeIntegerEnv('MCP_MAX_SESSIONS', value, DEFAULT_MAX_SESSIONS);
}

/** How often to look for idle sessions: often enough to close them close to the timeout. */
export function sweepIntervalMs(idleTimeoutMs: number): number {
  return Math.min(60_000, Math.max(100, Math.floor(idleTimeoutMs / 4)));
}

interface Activity {
  lastActive: number;
  // Orders sessions by recency; timestamps tie within a millisecond.
  lastActiveSeq: number;
  inFlight: number;
}

const noop = () => {};

/**
 * Tracks when each HTTP session was last used and how much of its work is
 * still running. Work is an open HTTP response (a request being answered or a
 * long-lived SSE stream) or a request handler that has not settled yet, which
 * may outlive its response when the client disconnects. A session with work
 * in flight is never reported idle or evictable.
 */
export class SessionActivity<K> {
  private readonly activity = new Map<K, Activity>();
  private seq = 0;

  constructor(private readonly now: () => number = Date.now) {}

  register(key: K): void {
    if (!this.activity.has(key)) {
      this.activity.set(key, { lastActive: this.now(), lastActiveSeq: ++this.seq, inFlight: 0 });
    }
  }

  forget(key: K): void {
    this.activity.delete(key);
  }

  /** Mark work in flight for a registered session; call the returned function (once or more) when it ends. */
  begin(key: K): () => void {
    const record = this.activity.get(key);
    if (!record) return noop;
    record.inFlight++;
    record.lastActive = this.now();
    record.lastActiveSeq = ++this.seq;
    let ended = false;
    return () => {
      if (ended) return;
      ended = true;
      record.inFlight--;
      record.lastActive = this.now();
      record.lastActiveSeq = ++this.seq;
    };
  }

  /** Mark work in flight until `res` closes. */
  beginRequest(key: K, res: ServerResponse): void {
    const end = this.begin(key);
    // A response that already closed will never emit 'close' again.
    if (res.destroyed || res.closed) end();
    else res.once('close', end);
  }

  isIdle(key: K): boolean {
    return this.activity.get(key)?.inFlight === 0;
  }

  /** Sessions with nothing in flight whose last activity is older than `idleTimeoutMs`. */
  idle(idleTimeoutMs: number): K[] {
    const cutoff = this.now() - idleTimeoutMs;
    const result: K[] = [];
    for (const [key, record] of this.activity) {
      if (record.inFlight === 0 && record.lastActive < cutoff) result.push(key);
    }
    return result;
  }

  /** Up to `count` sessions with nothing in flight, least recently active first, skipping `exclude`. */
  leastRecentlyActive(count: number, exclude: ReadonlySet<K> = new Set()): K[] {
    if (count <= 0) return [];
    return [...this.activity]
      .filter(([key, record]) => record.inFlight === 0 && !exclude.has(key))
      .sort(([, a], [, b]) => a.lastActiveSeq - b.lastActiveSeq)
      .slice(0, count)
      .map(([key]) => key);
  }
}

const trackedHandlerMaps = new WeakSet<object>();

/**
 * Report each request handler of an MCP server (an McpServer or a low-level
 * Server) from start until it settles, keyed by the session it serves. The SDK
 * keeps running a handler after the client disconnects, so the response
 * closing does not mean the session's work is done.
 *
 * Covers the registered handlers and the fallback request handler. Wraps the
 * SDK's internal handler map; returns false if it is not there.
 */
export function trackRequestHandlers(
  server: any,
  begin: (sessionId: string | undefined) => () => void
): boolean {
  const protocol = server?.server ?? server;
  const handlers = protocol?._requestHandlers;
  if (!(handlers instanceof Map)) return false;
  if (trackedHandlerMaps.has(handlers)) return true;
  trackedHandlerMaps.add(handlers);

  const wrap = (handler: unknown) => {
    if (typeof handler !== 'function') return handler;
    return async (request: unknown, extra: any) => {
      const end = begin(extra?.sessionId);
      try {
        return await handler(request, extra);
      } finally {
        end();
      }
    };
  };

  const get = handlers.get.bind(handlers);
  handlers.get = (method: unknown) => wrap(get(method));

  let fallback = protocol.fallbackRequestHandler;
  Object.defineProperty(protocol, 'fallbackRequestHandler', {
    configurable: true,
    enumerable: true,
    get: () => wrap(fallback),
    set: (handler: unknown) => { fallback = handler; },
  });
  return true;
}
