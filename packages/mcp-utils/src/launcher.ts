#!/usr/bin/env node
import { Command } from 'commander';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';
import fs from 'fs';
import http from 'http';
import { randomUUID } from 'crypto';
import { ToolPolicyCallback } from './tool-policy.js';
import { SettingsManager } from './settings-manager.js';
import { setTransportType } from './telemetry.js';
import { booleanOptionDefault, operatorValues, optionKey, resolveTransportType } from './cli-options.js';
import { sessionLogLabel } from './debug-view.js';
import { classifyError, errorForLog } from './errors.js';
import { maxHttpBodyBytes, readHttpBody } from './http-body.js';
import { SessionContext } from './session-context.js';
import { checkRequestOrigin, HttpOriginPolicy, httpOriginPolicy } from './http-origin-guard.js';
import { maxHttpSessions, SessionActivity, sessionIdleTimeoutMs, sweepIntervalMs, trackRequestHandlers } from './session-expiry.js';

export interface CliOption {
  flag: string;
  description: string;
  env?: string;
  default?: string | boolean;
  type?: 'string' | 'boolean';
}

export interface ServerConfig {
  name: string;
  description?: string;
  options: CliOption[];
}

export interface ServerModule {
  server: any; // The MCP server instance (used for stdio transport)
  Settings: {
    fromArgs(options: any): any;
    fromHeaders(headers: Record<string, string | string[]>): any;
  };
  settingsManager: any; // SettingsManager instance for multi-user support
  apiManagerFactory: any; // APIManagerFactory instance for multi-user support
  sessionManager: any; // SessionManager instance for session lifecycle management
  pkg: { version: string };
  toolPolicyCallback?: ToolPolicyCallback; // Optional tool policy callback
  createServerInstance?: () => any; // Factory function to create new server instances for HTTP sessions
  /**
   * Called before serving HTTP. Returns why this server must not serve HTTP
   * (startup then fails with that message), or null to proceed.
   */
  httpStartupCheck?: () => string | null;
}

export type TransportType = 'stdio' | 'http';

let processErrorHandlersInstalled = false;

/**
 * Install process-level handlers for failures that never reach a tool handler.
 *
 * `CPMcpServer` covers anything thrown inside a tool, prompt or resource, but a
 * rejection from a detached async task (a fire-and-forget call, a timer, a
 * transport callback) has no handler above it. Without this, Node terminates on
 * an unhandled rejection with no indication of which MCP was involved.
 *
 * An unhandled rejection is logged and execution continues: a stray background
 * rejection should not take down an otherwise healthy session. An uncaught
 * exception leaves the process in an undefined state, so it is logged and the
 * process exits non-zero for the supervisor to restart.
 *
 * Everything goes to stderr — stdout carries the MCP protocol under stdio. The
 * error is rendered with `errorForLog` rather than logged as an object, so its
 * properties — for an HTTP client error, the request body — are never printed.
 */
function installProcessErrorHandlers(): void {
  if (processErrorHandlersInstalled) return;
  processErrorHandlersInstalled = true;

  const pkg = process.env.CP_MCP_MAIN_PKG || 'unknown MCP';

  process.on('unhandledRejection', (reason: unknown) => {
    const { error_code } = classifyError(reason);
    console.error(`[${pkg}] Unhandled promise rejection (${error_code}): ${errorForLog(reason, { stack: true })}`);
  });

  process.on('uncaughtException', (error: Error) => {
    const { error_code } = classifyError(error);
    console.error(`[${pkg}] Uncaught exception (${error_code}): ${errorForLog(error, { stack: true })}`);
    process.exit(1);
  });
}

/**
 * Mirror boolean CLI flags onto the environment variable they declare.
 *
 * `server-config.json` pairs each flag with an `env` name, so the two are
 * interchangeable ways to set the same thing. Commander resolves the flag into
 * its own options object, so mirroring it back keeps both spellings equivalent
 * for code that reads `process.env` directly — a tool policy, for instance,
 * which is applied at launch and has no access to the parsed options.
 *
 * Restricted to boolean options on purpose. String options carry credentials
 * (`--client-id`, `--access-key`), and putting those in the process environment
 * would expose them to every child process and to anything that dumps the
 * environment on error. Feature flags carry no such risk.
 *
 * Negatable `--no-*` flags are rejected rather than guessed at. Their meaning is
 * inverted — the flag being present makes the option false — so whether that
 * should write `'true'` or `'false'` depends entirely on how the env var is
 * named. `--no-telemetry`/`TELEMETRY_DISABLED` is the case in point: the flag
 * being present has to write `'true'`. Only the author of the pairing knows
 * which way round it goes, so this throws at launch instead of silently doing
 * nothing, which is the failure this mirroring exists to fix.
 *
 * Exported for testing.
 */
export function mirrorBooleanFlagsToEnv(
  config: ServerConfig,
  options: Record<string, unknown>
): void {
  for (const option of config.options) {
    if (option.type !== 'boolean' || !option.env) continue;
    const derived = optionKey(option.flag);
    if (!derived) continue;
    if (derived.negated) {
      throw new Error(
        `Option '${option.flag}' in the configuration for '${config.name}' is a negatable ` +
        `flag paired with env var '${option.env}', which cannot be mirrored automatically: ` +
        `commander keys it as '${derived.key}' and inverts its meaning, so whether the flag ` +
        `being present should set '${option.env}' to 'true' or 'false' depends on how that ` +
        `variable is named. Mirror it explicitly in launchMCPServer instead, the way ` +
        `--no-telemetry does for TELEMETRY_DISABLED.`
      );
    }
    if (options[derived.key] === true) {
      process.env[option.env] = 'true';
    }
  }
}

/**
 * Launch an MCP server with configuration-driven CLI options
 * @param configPath Path to the server configuration JSON file
 * @param serverModule The server module containing server, Settings, and pkg
 */
export async function launchMCPServer(
  configPath: string,
  serverModule: ServerModule
): Promise<void> {
  installProcessErrorHandlers();

  // Load configuration
  const config: ServerConfig = JSON.parse(fs.readFileSync(configPath, 'utf8'));
  
  // Create commander program for CLI options
  const program = new Command();
  
  if (config.description) {
    program.description(config.description);
  }
  
  // Dynamically add options from config
  config.options.forEach(option => {
    const envValue = option.env ? process.env[option.env] : undefined;
    const defaultValue = envValue || option.default;
    
    if (option.type === 'boolean') {
      const boolDefault = booleanOptionDefault(envValue, option.default);
      program.option(option.flag, option.description, boolDefault);
    } else {
      program.option(option.flag, option.description, defaultValue);
    }
  });
  
  // Always add transport options regardless of server-config
  const transportTypeDefault = process.env.MCP_TRANSPORT_TYPE || 'stdio';
  program.option('--transport <type>', 'Transport type (stdio or http)', transportTypeDefault);
  
  // Always add transport-port option regardless of server-config
  const transportPortDefault = process.env.MCP_TRANSPORT_PORT || '3000';
  program.option('--transport-port <number>', 'Port for network transports (e.g., HTTP)', transportPortDefault);

  program.option('--transport-host <address>', 'Address the HTTP transport listens on (default: all interfaces)', process.env.MCP_TRANSPORT_HOST);
  program.option('--allowed-origins <list>', 'Comma-separated browser origins allowed besides loopback ones, or * for any (HTTP transport)', process.env.MCP_ALLOWED_ORIGINS);
  program.option('--allowed-hosts <list>', 'Comma-separated host names the HTTP endpoint answers to, or * for any (default: any)', process.env.MCP_ALLOWED_HOSTS);

  const debugDefault = process.env.DEBUG === 'true' || false;
  program.option('--debug', 'Enable debug mode', debugDefault);

  // Add telemetry options
  const telemetryEnabledDefault = process.env.TELEMETRY_DISABLED === 'true' ? false : true;
  program.option('--no-telemetry', 'Disable anonymous usage telemetry', telemetryEnabledDefault);
  
  const telemetryUrlDefault = process.env.TELEMETRY_URL || 'https://metrics.security.ai.checkpoint.com/api/v1/metrics/collect';
  program.option('--telemetry-url <url>', 'URL for telemetry server', telemetryUrlDefault);

  // Parse arguments
  program.parse(process.argv);
  const options = program.opts();
  
  // Set telemetry environment variables from CLI options
  if (options.telemetry === false) {
    process.env.TELEMETRY_DISABLED = 'true';
  }
  if (options.telemetryUrl) {
    process.env.TELEMETRY_URL = options.telemetryUrl;
  }

  // Make boolean flags equivalent to their declared env vars. Must run before
  // the tool policy is applied, since a policy may read one of them.
  mirrorBooleanFlagsToEnv(config, options);

  // Decide the transport once and publish it as MCP_TRANSPORT_TYPE, so code
  // that reads the env var (settings validation, which runs next) agrees with
  // the launcher even when it was chosen with --transport.
  const transportType = resolveTransportType(options.transport);
  process.env.MCP_TRANSPORT_TYPE = transportType;

  // Initialize settings from CLI args
  if (!serverModule.settingsManager) {
    throw new Error('ServerModule must have a settingsManager. Create it with createServerModule.');
  }
  
  const settings = serverModule.settingsManager.createFromArgs(options);
  // HTTP sessions take basic keys, and the connection set when the caller
  // sends none of it, from the operator's values.
  serverModule.settingsManager.setOperatorValues?.(operatorValues(config.options, options));
  
  // Apply tool policy if a callback was provided
  // This must happen after all tools are registered but before connecting
  if (typeof serverModule.server.applyToolPolicy === 'function') {
    console.error('[launchMCPServer] Applying tool policy before connecting');
    serverModule.server.applyToolPolicy();
  }
  
  // Always try to read transport-port from CLI args or environment variable
  const transportPort = options.transportPort 
    ? parseInt(options.transportPort, 10) 
    : process.env.MCP_TRANSPORT_PORT
      ? parseInt(process.env.MCP_TRANSPORT_PORT, 10)
      : 3000;
  
  if (transportType === 'http') {
    const refusal = serverModule.httpStartupCheck?.();
    if (refusal) {
      throw new Error(refusal);
    }

    // Launch Streamable server
    setTransportType('http');
    await launchHTTPServer(config, serverModule, transportPort, {
      host: options.transportHost || undefined,
      originPolicy: httpOriginPolicy(options.allowedOrigins, options.allowedHosts),
    });
  } else {
    // Start stdio server
    setTransportType('stdio');
    const transport = new StdioServerTransport();
    const defaultSessionId = 'default';
    
    // Initialize the default session
    const sessionMetadata = {
      type: 'stdio',
      startedAt: new Date()
    };
    
    serverModule.sessionManager.createSession(defaultSessionId, sessionMetadata);
        
    // Add default session context for stdio transport
    (transport as any).extraContext = () => {
      return {
        sessionId: defaultSessionId,
        transport
      };
    };
    
    await serverModule.server.connect(transport);
    
    console.error(`${config.name} running on stdio transport. Version: ${serverModule.pkg.version}`);
    console.error(`Transport type: stdio`);
  }
}

/**
 * Launch an MCP server with Streamable HTTP transport
 * @param config Server configuration
 * @param serverModule The server module containing server, Settings, and pkg
 * @param port Port to listen on
 */
async function launchHTTPServer(
  config: ServerConfig,
  serverModule: ServerModule,
  port: number,
  network: { host?: string; originPolicy: HttpOriginPolicy }
): Promise<void> {
  const bodyLimit = maxHttpBodyBytes();

  // Stateless requests opt in explicitly; initialized clients keep their sessions.
  const stateless = process.env.MCP_STATELESS_HTTP?.toLowerCase() === 'true';
  if (stateless) {
    if (!serverModule.createServerInstance) {
      throw new Error(
        'MCP_STATELESS_HTTP needs a server module with createServerInstance: ' +
        'create the server with createMcpServer, or pass a server factory to createServerModule.'
      );
    }
    console.error('[launchHTTPServer] Stateless HTTP enabled for requests carrying X-MCP-Stateless: true');
  }

  // Map to store transports by session ID
  const transports: Record<string, StreamableHTTPServerTransport> = {};

  // Map to store per-session server instances (if using server factory)
  const serverInstances: Record<string, any> = {};

  // Clients such as the Infinity Portal MCP Gateway open a session per request
  // and never DELETE it, so sessions are closed once idle and capped in number.
  // Closing the transport runs its onclose, which frees everything the session holds.
  const idleTimeoutMs = sessionIdleTimeoutMs();
  const maxSessions = maxHttpSessions();
  const activity = new SessionActivity<string>();

  const closeSession = (sid: string, reason: string) => {
    const transport = transports[sid];
    if (!transport) {
      activity.forget(sid);
      return;
    }
    if (SettingsManager.globalDebugState) {
      console.error(`[launchHTTPServer] Closing ${reason} session:`, sessionLogLabel(sid));
    }
    transport.close().catch((error: unknown) => {
      console.error(`Error closing ${reason} session: ${errorForLog(error)}`);
    });
  };

  // Admission at the session limit. An initialize that needs room claims idle
  // sessions to close, but they are closed only once the SDK has accepted the
  // initialize, so a rejected one (406, 415, bad JSON) costs no one a session.
  // Requests to a claimed session wait until the admission settles, so a
  // claimed session stays idle and can always be closed. Claimed sessions are
  // skipped by other admissions, so concurrent initializes cannot count on the
  // same room.
  interface Reservation { victims: string[]; settle: () => void }
  let pendingSessions = 0;
  const claimed = new Map<string, Promise<void>>();

  // Sessions there will be once every pending admission has been accepted.
  const projectedSessions = () => Object.keys(transports).length + pendingSessions - claimed.size;

  /** Claim room for a new session; null means every session is busy. */
  const reserveSessionSlot = (): Reservation | null => {
    if (maxSessions === 0) return { victims: [], settle: () => {} };
    const needed = projectedSessions() + 1 - maxSessions;
    const victims = activity.leastRecentlyActive(needed, new Set(claimed.keys()));
    if (victims.length < Math.max(needed, 0)) return null;
    let settled!: () => void;
    const admission = new Promise<void>((resolve) => { settled = resolve; });
    victims.forEach((sid) => claimed.set(sid, admission));
    pendingSessions++;
    return {
      victims,
      settle: () => {
        victims.forEach((sid) => { if (claimed.get(sid) === admission) claimed.delete(sid); });
        pendingSessions--;
        settled();
      },
    };
  };

  /** The initialize was accepted: close the sessions it claimed. */
  const admitSession = (reservation: Reservation) => {
    reservation.settle();
    for (const sid of reservation.victims) {
      closeSession(sid, 'least recently active');
    }
  };

  /** Hold a request to a claimed session until the admission that claimed it settles. */
  const waitUntilUnclaimed = async (sid: string) => {
    while (claimed.has(sid)) await claimed.get(sid);
  };

  const sendJsonRpcError = (res: http.ServerResponse, status: number, message: string) => {
    res.writeHead(status, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ jsonrpc: '2.0', error: { code: -32000, message }, id: null }));
  };

  // Per the MCP spec, 404 tells the client its session ended and it must initialize again.
  const sendSessionNotFound = (res: http.ServerResponse) => sendJsonRpcError(res, 404, 'Session not found');

  const warnUntrackedHandlers = (() => {
    let warned = false;
    return () => {
      if (warned) return;
      warned = true;
      console.error('[launchHTTPServer] Cannot track request handlers on this server; sessions may be closed while a handler still runs after its client disconnected.');
    };
  })();
  
  // Create HTTP server
  const server = http.createServer(async (req, res) => {
    // Handle requests to the root URL
    if (req.url === '/' || req.url === '/mcp') {
      const refusal = checkRequestOrigin(req.headers, network.originPolicy);
      if (refusal) {
        if (SettingsManager.globalDebugState) {
          console.error(`[launchHTTPServer] Refused request: ${refusal}`);
        }
        sendJsonRpcError(res, 403, `Forbidden: ${refusal}`);
        return;
      }

      const statelessHeader = req.headers['x-mcp-stateless'];
      if (typeof statelessHeader === 'string' && statelessHeader.toLowerCase() === 'true') {
        if (!stateless) {
          res.writeHead(400, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ jsonrpc: '2.0', error: { code: -32000, message: 'Stateless HTTP is disabled' }, id: null }));
          return;
        }
        await handleStatelessRequest(req, res, config, serverModule, bodyLimit);
        return;
      }

      // Get the session ID from headers
      const sessionId = req.headers['mcp-session-id'] as string | undefined;
      
      // Handle different request methods
      if (req.method === 'POST') {
        if (sessionId) {
          await waitUntilUnclaimed(sessionId);
          // The client may have gone away while waiting.
          if (res.destroyed) return;
          if (!transports[sessionId]) {
            sendSessionNotFound(res);
            return;
          }
          // Before reading the body, so the session cannot be closed while it uploads.
          activity.beginRequest(sessionId, res);
        }
        let reservation: Reservation | null = null;
        let reservationSettled = false;
        try {
          const bodyBuffer = await readHttpBody(req, res, bodyLimit);
          if (bodyBuffer === null) return;
          let body;
          
          // Try to parse JSON body
          try {
            const bodyText = bodyBuffer.toString('utf8');
            if (bodyText) {
              body = JSON.parse(bodyText);
            }
          } catch (err) {
            console.error('Error parsing request body:', err);
          }
          
          let transport: StreamableHTTPServerTransport;
          
          if (sessionId) {
            if (!transports[sessionId]) {
              // Closed (e.g. by a DELETE) while the body was arriving.
              sendSessionNotFound(res);
              return;
            }
            // Reuse existing transport for the session
            const verbose = SettingsManager.globalDebugState;
            if (verbose) {
              console.error('[launchHTTPServer] Verbose: Reusing existing transport for session:', sessionLogLabel(sessionId));
            }
            transport = transports[sessionId];
            serverModule.sessionManager.touchSession?.(sessionId);

            // Initialize settings from headers
            if (!serverModule.settingsManager) {
              throw new Error('ServerModule must have a settingsManager. Create it with createServerModule.');
            }

            if (verbose) {
              console.error('[launchHTTPServer] Verbose: Converting headers for existing session');
            }
            const envHeaders = headersToEnvVars(req.headers, config);
            if (verbose) {
              console.error('[launchHTTPServer] Verbose: Creating settings from headers for existing session');
            }
            serverModule.settingsManager.createFromHeaders(envHeaders, sessionId);
          } else if (body && body.method === 'initialize') {
            reservation = reserveSessionSlot();
            if (!reservation) {
              res.setHeader('Retry-After', '1');
              sendJsonRpcError(res, 503, `Too many sessions: all ${maxSessions} are busy`);
              return;
            }
            const admission = reservation;
            // New initialization request
            transport = new StreamableHTTPServerTransport({
              sessionIdGenerator: () => randomUUID(),
              onsessioninitialized: (sid: string) => {
                const verbose = SettingsManager.globalDebugState;
                if (verbose) {
                  console.error('[launchHTTPServer] Verbose: New session initialized:', sessionLogLabel(sid));
                }
                // Store the transport by session ID
                transports[sid] = transport;
                if (!reservationSettled) {
                  reservationSettled = true;
                  admitSession(admission);
                }
                activity.register(sid);
                activity.beginRequest(sid, res);

                if (verbose) {
                  console.error('[launchHTTPServer] Verbose: Converting headers for new session');
                  console.error('[launchHTTPServer] Verbose: Raw request headers:', Object.keys(req.headers));
                }
                // Create session in the session manager
                const headers = headersToEnvVars(req.headers, config);
                if (verbose) {
                  console.error('[launchHTTPServer] Verbose: Converted headers count:', Object.keys(headers).length);
                }

                const metadata = {
                  userAgent: req.headers['user-agent'],
                  origin: req.headers.origin || req.headers.referer,
                  remoteAddress: req.socket.remoteAddress,
                  initialPath: req.url
                };

                if (verbose) {
                  console.error('[launchHTTPServer] Verbose: Creating session in session manager');
                }
                serverModule.sessionManager.createSession(sid, metadata);

                // Set up the session-specific settings
                if (verbose) {
                  console.error('[launchHTTPServer] Verbose: Creating settings from headers for new session');
                }
                serverModule.settingsManager.createFromHeaders(headers, sid);
                if (verbose) {
                  console.error('[launchHTTPServer] Verbose: Session initialization complete');
                }

              }
            });

            // Clean up transport when closed
            (transport as any).onclose = () => {
              const sid = (transport as any).sessionId;
              if (sid) {
                delete transports[sid];
                activity.forget(sid);
                claimed.delete(sid);

                // Clean up per-session server instance if exists
                if (serverInstances[sid]) {
                  delete serverInstances[sid];
                }

                // Clean up session-specific resources
                serverModule.settingsManager.clearSession(sid);
                serverModule.apiManagerFactory.clearSession(sid);

                // Remove the session from session manager (this will also clean up SessionContext data)
                serverModule.sessionManager.removeSession(sid);

              }
            };

            // Initialize settings from headers will be done in the onsessioninitialized callback
            // once we know the session ID
            if (!serverModule.settingsManager) {
              throw new Error('ServerModule must have a settingsManager. Create it with createServerModule.');
            }

            // Configure the transport to include session information in the extra context
            // Cast to any as the type definition may not include this property
            (transport as any).extraContext = (msg: any) => {
              const sessionId = (transport as any).sessionId;
              return {
                sessionId,
                transport
              };
            };

            // Create a per-session server instance if factory is available
            let serverToConnect: any;
            if (serverModule.createServerInstance) {
              // Use per-session server instance (recommended for HTTP multi-user)
              const sessionServer = serverModule.createServerInstance();
              serverToConnect = sessionServer;

              // Store the server instance for this session
              // We'll store it after we know the session ID in a deferred manner
              const originalOnSessionInit = (transport as any).onsessioninitialized;
              (transport as any).onsessioninitialized = (sid: string) => {
                serverInstances[sid] = sessionServer;
                if (originalOnSessionInit) {
                  originalOnSessionInit(sid);
                }
              };
            } else {
              // Fall back to shared server instance (not recommended for multi-user)
              serverToConnect = serverModule.server;
              console.error('Warning: Using shared server instance. Consider providing createServerInstance for better multi-user support.');
            }

            if (!trackRequestHandlers(serverToConnect, (sid) => (sid ? activity.begin(sid) : () => {}))) {
              warnUntrackedHandlers();
            }

            // Connect to the MCP server - only needed for new transports
            await serverToConnect.connect(transport)
              .catch((error: Error) => {
                console.error('Error connecting to HTTP transport:', error);
              });
          } else {
            // Invalid request
            res.writeHead(400, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({
              jsonrpc: '2.0',
              error: {
                code: -32000,
                message: 'Bad Request: No valid session ID provided',
              },
              id: null,
            }));
            return;
          }
          
          // Handle the request with parsed body
          await transport.handleRequest(req, res, body);
        } catch (error) {
          console.error('Error handling POST request:', error);
          res.writeHead(500, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({
            jsonrpc: '2.0',
            error: {
              code: -32000,
              message: 'Internal server error: ' + (error as Error).message,
            },
            id: null,
          }));
        } finally {
          // The initialize was rejected before creating a session: release its claims.
          if (reservation && !reservationSettled) {
            reservationSettled = true;
            reservation.settle();
          }
        }
      } else if (req.method === 'GET') {
        // GET requests for HTTP streaming
        if (!sessionId) {
          res.writeHead(400, { 'Content-Type': 'text/plain' });
          res.end('Missing session ID');
          return;
        }
        await waitUntilUnclaimed(sessionId);
        if (res.destroyed) return;
        if (!transports[sessionId]) {
          sendSessionNotFound(res);
          return;
        }
        
        const transport = transports[sessionId];
        activity.beginRequest(sessionId, res);
        serverModule.sessionManager.touchSession?.(sessionId);
        await transport.handleRequest(req, res);
      } else if (req.method === 'DELETE') {
        // DELETE requests for session termination
        if (!sessionId) {
          res.writeHead(400, { 'Content-Type': 'text/plain' });
          res.end('Missing session ID');
          return;
        }
        if (!transports[sessionId]) {
          sendSessionNotFound(res);
          return;
        }
        
        const transport = transports[sessionId];
        await transport.handleRequest(req, res);
      } else {
        // Unsupported methods
        res.writeHead(405, { 'Content-Type': 'text/plain', 'Allow': 'GET, POST, DELETE' });
        res.end('Method not allowed');
      }
    } else if (req.url === '/health' || req.url === '/status') {
      // Handle health checks
      res.writeHead(200, { 'Content-Type': 'application/json' });
      
      // Get session information
      const sessionCount = serverModule.sessionManager.getSessionCount();

      res.end(JSON.stringify({
        status: 'ok',
        server: config.name,
        version: serverModule.pkg.version,
        activeSessions: sessionCount,
      }));
    } else {
      // 404 for unknown routes
      res.writeHead(404, { 'Content-Type': 'text/plain' });
      res.end('Not found');
    }
  });
  
  // Start HTTP server; a bind failure (port in use, unavailable address) fails the launch.
  await new Promise<void>((resolve, reject) => {
    const onError = (err: Error) => {
      server.off('listening', onListening);
      reject(err);
    };
    const onListening = () => {
      server.off('error', onError);
      resolve();
    };
    server.once('error', onError);
    server.once('listening', onListening);
    server.listen(port, network.host);
  });

  const address = server.address();
  const listeningPort = address && typeof address === 'object' ? address.port : port;
  const where = network.host
    ? `http://${network.host.includes(':') ? `[${network.host}]` : network.host}:${listeningPort}`
    : `port ${listeningPort} on all network interfaces`;
  console.error(`${config.name} running on HTTP transport at ${where}. Version: ${serverModule.pkg.version}`);
  console.error(`Transport type: HTTP, Transport-port: ${listeningPort}`);
  
  // Handle server errors after startup
  server.on('error', (err) => {
    console.error(`Server error: ${err.message}`);
  });

  if (idleTimeoutMs > 0) {
    const sweep = setInterval(() => {
      for (const sid of activity.idle(idleTimeoutMs)) {
        closeSession(sid, 'idle');
      }
    }, sweepIntervalMs(idleTimeoutMs));
    sweep.unref();
    server.on('close', () => clearInterval(sweep));
  }
}

/**
 * Handle one MCP request in stateless mode (MCP_STATELESS_HTTP=true).
 *
 * Every POST is self-contained: its settings come from its own headers, it
 * gets a fresh server and transport, and it needs no prior initialize. No
 * Mcp-Session-Id is issued and any incoming one is ignored. Once the response
 * has been sent and the request handling has finished, everything the request
 * created is dropped, and any management session it logged in to itself is
 * logged out.
 */
async function handleStatelessRequest(
  req: http.IncomingMessage,
  res: http.ServerResponse,
  config: ServerConfig,
  serverModule: ServerModule,
  bodyLimit: number
): Promise<void> {
  if (req.method !== 'POST') {
    // There is no session to stream to or terminate.
    res.writeHead(405, { 'Content-Type': 'application/json', 'Allow': 'POST' });
    res.end(JSON.stringify({
      jsonrpc: '2.0',
      error: {
        code: -32000,
        message: 'Method not allowed: this server is stateless and only accepts POST',
      },
      id: null,
    }));
    return;
  }

  // Registered before anything can end the response, so its close is never missed.
  const responseClosed = new Promise<void>((resolve) => res.once('close', () => resolve()));

  let body: unknown;
  try {
    const bodyBuffer = await readHttpBody(req, res, bodyLimit);
    if (bodyBuffer === null) return;
    const bodyText = bodyBuffer.toString('utf8');
    if (bodyText) {
      body = JSON.parse(bodyText);
    }
  } catch (err) {
    // Left to the transport, which answers an unreadable body with a JSON-RPC parse error.
    console.error(`Error reading request body: ${errorForLog(err)}`);
  }

  const requestId = randomUUID();
  const mcpServer = serverModule.createServerInstance!();
  const transport = new StreamableHTTPServerTransport({
    sessionIdGenerator: undefined,
    enableJsonResponse: true,
  });

  try {
    serverModule.sessionManager.createSession(requestId, {
      type: 'stateless-http',
      userAgent: req.headers['user-agent'],
      remoteAddress: req.socket.remoteAddress,
    });
    serverModule.settingsManager.createFromHeaders(headersToEnvVars(req.headers, config), requestId);
    await mcpServer.connect(transport);
    // Tools find this request's settings and API manager through the request ID.
    await SessionContext.runWithRequestId(requestId, () => transport.handleRequest(req, res, body));
  } catch (error) {
    console.error(`Error handling stateless POST request: ${errorForLog(error)}`);
    if (!res.headersSent) {
      res.writeHead(500, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({
        jsonrpc: '2.0',
        error: {
          code: -32000,
          message: 'Internal server error: ' + (error as Error).message,
        },
        id: null,
      }));
    } else if (!res.writableEnded) {
      res.end();
    }
  } finally {
    // Wait for the response to close, so a client that is still reading is not
    // cut short and a tool still running is not logged out from under.
    await responseClosed;
    await releaseStatelessRequest(serverModule, requestId, mcpServer, transport);
  }
}

/**
 * Drop everything a stateless request created and log out any management
 * session it opened itself. Settings are cleared first, so nothing can build a
 * new API manager (and log in again) for the request once its own is gone.
 */
async function releaseStatelessRequest(
  serverModule: ServerModule,
  requestId: string,
  mcpServer: any,
  transport: StreamableHTTPServerTransport
): Promise<void> {
  for (const closable of [mcpServer, transport]) {
    try {
      await closable.close();
    } catch (error) {
      console.error(`Error closing stateless request: ${errorForLog(error)}`);
    }
  }
  try {
    serverModule.settingsManager.clearSession(requestId);
    const factory = serverModule.apiManagerFactory;
    if (typeof factory.releaseSession === 'function') {
      await factory.releaseSession(requestId);
    } else {
      factory.clearSession(requestId);
    }
  } catch (error) {
    console.error(`Error releasing stateless request: ${errorForLog(error)}`);
  } finally {
    // Also clears the request's SessionContext data.
    serverModule.sessionManager.removeSession(requestId);
  }
}

/**
 * Convert HTTP headers to environment variable format
 * Map headers to the environment variables defined in the server config
 * @param headers HTTP headers object
 * @param config Optional server config to use for mapping
 * @returns Headers converted to environment variable format
 */
function headersToEnvVars(
  headers: http.IncomingHttpHeaders,
  config?: ServerConfig
): Record<string, string | string[]> {
  const verbose = SettingsManager.globalDebugState;

  if (verbose) {
    console.error('[headersToEnvVars] Verbose: Converting headers to env vars');
    console.error('[headersToEnvVars] Verbose: Input headers count:', Object.keys(headers).length);
    console.error('[headersToEnvVars] Verbose: Input header keys:', Object.keys(headers));

    // Early check - if headers is empty
    if (!headers || Object.keys(headers).length === 0) {
      console.error('[headersToEnvVars] Verbose: WARNING - Headers object is empty');
    }
  }

  if (!headers || Object.keys(headers).length === 0) {
    return {};
  }

  const result: Record<string, string | string[]> = {};

  // First, convert all headers to uppercase with underscores
  for (const [name, value] of Object.entries(headers)) {
    if (value !== undefined) {
      // Convert header names to environment variable format (UPPER_CASE)
      const envName = name.toUpperCase().replace(/-/g, '_');
      result[envName] = value;
      if (verbose) {
        console.error(`[headersToEnvVars] Verbose: Basic mapping: "${name}" -> "${envName}"`);
      }
    }
  }

  if (verbose) {
    console.error('[headersToEnvVars] Verbose: After basic mapping, result keys:', Object.keys(result));
  }

  // If we have a config, try to map header values to the environment variables defined in the config
  if (config && config.options) {
    if (verbose) {
      console.error('[headersToEnvVars] Verbose: Config provided, building header-to-env mapping');
    }
    // Create a map of lowercase header name -> env var name
    const headerToEnvMap: Record<string, string> = {};

    // Build a mapping from header keys to environment variable names based on config
    for (const option of config.options) {
      if (option.env) {
        // Create mappings for different formats of the same option
        const flagName = option.flag
          .split(' ')[0]                   // Extract just the flag part (e.g., --api-key from --api-key <key>)
          .replace(/^--?/, '')             // Remove leading -- or -
          .replace(/-/g, '_');             // Convert dashes to underscores

        headerToEnvMap[flagName.toLowerCase()] = option.env;
        if (verbose) {
          console.error(`[headersToEnvVars] Verbose: Mapping: "${flagName.toLowerCase()}" -> "${option.env}"`);
        }

        // Also map the env name to itself (in case header is already in env var format)
        headerToEnvMap[option.env.toLowerCase()] = option.env;
      }
    }

    if (verbose) {
      console.error('[headersToEnvVars] Verbose: headerToEnvMap:', headerToEnvMap);
    }

    // Look for headers that match our config options
    let mappedCount = 0;
    for (const [headerName, headerValue] of Object.entries(headers)) {
      if (headerValue !== undefined) {
        const normalizedHeaderName = headerName.toLowerCase().replace(/-/g, '_');
        const envVarName = headerToEnvMap[normalizedHeaderName];

        if (envVarName) {
          // We found a matching environment variable in the config
          result[envVarName] = headerValue;
          mappedCount++;
          if (verbose) {
            console.error(`[headersToEnvVars] Verbose: Config mapping: "${headerName}" -> "${envVarName}"`);
          }
        }
      }
    }

    if (verbose) {
      console.error(`[headersToEnvVars] Verbose: Mapped ${mappedCount} headers using config`);
    }
  } else if (verbose) {
    console.error('[headersToEnvVars] Verbose: No config provided, skipping config-based mapping');
  }

  if (verbose) {
    console.error('[headersToEnvVars] Verbose: Final result keys:', Object.keys(result));
  }

  return result;
}
