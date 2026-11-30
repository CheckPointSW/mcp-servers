import { getObjectShape, normalizeObjectSchema } from '@modelcontextprotocol/sdk/server/zod-compat.js';
import { McpErrorCode, McpToolError } from './errors.js';

// Callers copy parameter names out of descriptions, error messages and responses,
// which use the upstream API's hyphenated spelling, while schemas are snake_case.
// A plain z.object strips a key it does not know, so `show-as-ranges` used to be
// dropped without a word and the call answered a different question. No argument
// may be discarded without the caller being told: a spelling variant is renamed to
// the schema's spelling, and any other key the call would lose fails it.

const MAX_REPORTED_KEYS = 10;

/** Lowercase, letters and digits only: `details-level`, `Details_Level` and `detailsLevel` are one name. */
export function canonicalArgName(name: string): string {
  return name.toLowerCase().replace(/[^a-z0-9]/g, '');
}

/** A client-supplied key made safe to echo into an error, which lands in a model's context, and a log. */
function safeKey(key: string): string {
  return key.replace(/[^\w.-]/g, '?').slice(0, 64);
}

/**
 * A loose schema hands unknown keys to the handler, so nothing is discarded and nothing is changed.
 * The SDK accepts both Zod versions: Zod 4 marks a loose object with a catchall other than `never`,
 * Zod 3 with `unknownKeys: 'passthrough'` or a catchall other than `ZodNever`.
 */
function passesUnknownKeys(schema: any): boolean {
  const v4 = schema?._zod?.def;
  if (v4) return v4.catchall !== undefined && v4.catchall?._zod?.def?.type !== 'never';
  const v3 = schema?._def;
  return v3?.unknownKeys === 'passthrough' || (v3?.catchall !== undefined && v3.catchall?._def?.typeName !== 'ZodNever');
}

export interface ArgNameResult {
  args: unknown;
  /** `from -> to`, for every key renamed to its schema spelling. */
  renamed: string[];
  /** Keys the call would lose: unknown, ambiguous, or a second spelling of a parameter already sent. */
  rejected: string[];
  /** The schema's parameter names, for the error that reports `rejected`. */
  accepted: string[];
}

/**
 * Rename top-level argument keys that spell a schema parameter differently, and
 * collect every key validation would otherwise strip.
 *
 * A key is renamed only when it is the sole key mapping to that parameter, the
 * parameter was not also sent under its own name, and no other parameter shares
 * its canonical form. Values and nested keys are data and are never rewritten.
 */
export function normalizeArgNames(inputSchema: unknown, args: unknown): ArgNameResult {
  const unchanged: ArgNameResult = { args, renamed: [], rejected: [], accepted: [] };
  if (args === null || typeof args !== 'object' || Array.isArray(args)) return unchanged;

  // No schema means a tool without parameters: the SDK ignores whatever was sent.
  let shape: Record<string, unknown> = {};
  if (inputSchema !== undefined) {
    const objectSchema = normalizeObjectSchema(inputSchema as any);
    // A union or other non-object schema validates as a whole; leave it to the SDK.
    if (!objectSchema || passesUnknownKeys(objectSchema)) return unchanged;
    shape = getObjectShape(objectSchema) ?? {};
  }

  // canonical form -> parameter, or null where two parameters share one.
  const params = new Map<string, string | null>();
  for (const param of Object.keys(shape)) {
    const canonical = canonicalArgName(param);
    params.set(canonical, params.has(canonical) ? null : param);
  }

  const isParam = (key: string) => Object.prototype.hasOwnProperty.call(shape, key);
  const entries = Object.entries(args);
  const sent = new Set(entries.map(([key]) => key));
  const target = (key: string) => {
    const param = params.get(canonicalArgName(key));
    return param && !sent.has(param) ? param : undefined;
  };
  const claims = new Map<string, number>();
  for (const [key] of entries) {
    const param = isParam(key) ? undefined : target(key);
    if (param) claims.set(param, (claims.get(param) ?? 0) + 1);
  }

  const renamed: string[] = [];
  const rejected: string[] = [];
  const out = entries.map(([key, value]): [string, unknown] => {
    if (isParam(key)) return [key, value];
    const param = target(key);
    if (param && claims.get(param) === 1) {
      renamed.push(`${safeKey(key)} -> ${param}`);
      return [param, value];
    }
    rejected.push(safeKey(key));
    return [key, value];
  });

  // fromEntries defines own properties, so a `__proto__` key stays a plain key.
  return { args: renamed.length ? Object.fromEntries(out) : args, renamed, rejected, accepted: Object.keys(shape) };
}

/** The failure for a call that sent keys it would otherwise lose. */
export function rejectedArgsError(toolName: string, { rejected, accepted }: ArgNameResult): McpToolError {
  const shown = rejected.slice(0, MAX_REPORTED_KEYS).map((key) => `'${key}'`).join(', ');
  const more = rejected.length > MAX_REPORTED_KEYS ? ` and ${rejected.length - MAX_REPORTED_KEYS} more` : '';
  const options = accepted.length ? accepted.join(', ') : 'none';
  return new McpToolError(
    McpErrorCode.VALIDATION_ERROR,
    `Unrecognized argument(s) for tool '${toolName}': ${shown}${more}. ` +
      `Accepted arguments: ${options}. Each may be sent once, in any case or separator style.`
  );
}
