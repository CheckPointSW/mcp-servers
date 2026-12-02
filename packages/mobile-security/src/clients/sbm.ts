import type { ExternalTokenManager } from '@chkp/quantum-infra';

/** Base path of the Mobile Security (SBM) service behind the cloudinfra gateway. */
export const SBM_BASE_PATH = '/app/SBM';

/** Every call is bounded: a hung gateway must not pin a tool call open. */
const REQUEST_TIMEOUT_MS = 30_000;

/** Transient statuses retried (reads only; this client is GET-only). */
const RETRYABLE_STATUS = new Set([429, 502, 503, 504]);
const MAX_RETRIES = 2;
const RETRY_BASE_DELAY_MS = 500;
const RETRY_AFTER_CAP_MS = 5_000;

/**
 * Statuses the caller can fix by correcting the request. 401/403 bodies carry
 * auth diagnostics and are never relayed.
 */
const CALLER_CORRECTABLE_STATUS = new Set([400, 404, 409, 410, 412, 422]);

const MAX_CLIENT_FACING_MESSAGE_CHARS = 500;

/** Shown to the model on any authentication failure; contains no upstream text. */
export const AUTH_FAILED_HINT =
    'Authentication failed: verify that MOBILE_REGION matches the region of the account the API key was created in, and check the Client ID and Secret Key and that the key was created for the Mobile Security service.';

/** Same, for a forwarded portal token: the caller holds no key or region setting. */
export const HOSTED_AUTH_FAILED_HINT =
    'Authentication failed: the Infinity Portal session was rejected. Sign in to Infinity Portal again, and check that your account has access to Mobile Security in this region.';

const HOSTED_ACCESS_DENIED_HINT =
    'Access denied: your Infinity Portal account lacks permission for this data. Ask an administrator for a role that includes Mobile Security access.';

export type QueryValue = string | number | boolean | undefined;

function retryDelayMs(response: Response, attempt: number): number {
    const header = response.headers.get('Retry-After');
    const retryAfter = header && header.trim() !== '' ? Number(header) : NaN;
    if (Number.isFinite(retryAfter) && retryAfter >= 0) {
        return Math.min(retryAfter * 1000, RETRY_AFTER_CAP_MS);
    }
    return RETRY_BASE_DELAY_MS * (attempt + 1);
}

/**
 * A non-2xx SBM response. `message` is sanitized (method, path, status; never
 * the body). For caller-correctable statuses only, `upstreamMessage` carries
 * the body's client-facing message so the model can fix its arguments.
 */
export class SbmApiError extends Error {
    constructor(
        message: string,
        readonly status: number,
        readonly upstreamMessage?: string
    ) {
        super(message);
        this.name = 'SbmApiError';
    }

    get isCallerCorrectable(): boolean {
        return CALLER_CORRECTABLE_STATUS.has(this.status);
    }

    /**
     * Authored hint for auth failures; the upstream body itself is never
     * relayed. `forwardedToken` selects wording for a hosted caller, who has
     * no API key, Client ID or region setting to check.
     */
    authHintFor(forwardedToken: boolean): string | undefined {
        if (this.status === 403) {
            return forwardedToken
                ? HOSTED_ACCESS_DENIED_HINT
                : "Access denied: the API key lacks permission for this data. The key's role, chosen when it was created in Infinity Portal (Global Settings > API Keys), determines what it can read; create a key with a role that includes Mobile Security access.";
        }
        if (this.status === 401) {
            return forwardedToken ? HOSTED_AUTH_FAILED_HINT : AUTH_FAILED_HINT;
        }
        return undefined;
    }

    toModelText(): string {
        return this.upstreamMessage
            ? `${this.message} - ${this.upstreamMessage}`
            : this.message;
    }
}

/** The 2xx body was not JSON. Text is authored here, safe for the model. */
export class SbmContractError extends Error {
    readonly safeForModel = true;
    constructor(message: string) {
        super(message);
        this.name = 'SbmContractError';
    }
}

function redactToken(text: string, token: string): string {
    return token ? text.split(token).join('[REDACTED]') : text;
}

function clientFacingMessage(
    bodyText: string,
    token: string
): string | undefined {
    try {
        const parsed = JSON.parse(bodyText) as Record<string, unknown>;
        // Tastypie-style errors: { error: "..." } or { message: "..." }.
        const raw = parsed.message ?? parsed.error ?? parsed.detail;
        const message = Array.isArray(raw)
            ? raw.filter((m) => typeof m === 'string').join('; ')
            : raw;
        if (typeof message === 'string' && message.trim() !== '') {
            return redactToken(message, token).slice(
                0,
                MAX_CLIENT_FACING_MESSAGE_CHARS
            );
        }
    } catch {
        // Non-JSON body: operator-only.
    }
    return undefined;
}

/**
 * Read-only HTTP client for the Mobile Security external API:
 *   https://<cloudinfra-gw>/app/SBM/external_api/...
 * The portal token goes unchanged as `Authorization: Bearer`.
 */
export class SbmClient {
    constructor(
        private readonly host: string,
        private readonly tokenManager: Pick<ExternalTokenManager, 'getToken'>
    ) {}

    /** GET `path` (e.g. /external_api/v3/device/) and return the parsed JSON body. */
    async get(
        path: string,
        query?: Record<string, QueryValue>
    ): Promise<unknown> {
        const search = new URLSearchParams();
        for (const [key, value] of Object.entries(query ?? {})) {
            if (value !== undefined && value !== '') {
                search.set(key, String(value));
            }
        }
        const qs = search.toString();
        const url = `${this.host}${SBM_BASE_PATH}${path}${qs ? `?${qs}` : ''}`;

        let response: Response;
        let token = '';
        for (let attempt = 0; ; attempt++) {
            // Token per attempt: one that expired during a backoff is refreshed.
            token = await this.tokenManager.getToken();
            response = await fetch(url, {
                method: 'GET',
                headers: {
                    Accept: 'application/json',
                    Authorization: `Bearer ${token}`,
                },
                signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
            });
            if (
                response.ok ||
                !RETRYABLE_STATUS.has(response.status) ||
                attempt >= MAX_RETRIES
            ) {
                break;
            }
            await response.text().catch(() => ''); // drain before retrying
            await new Promise((resolve) =>
                setTimeout(resolve, retryDelayMs(response, attempt))
            );
        }

        if (!response.ok) {
            const text = await response.text().catch(() => '');
            // Operator-only: status and body length, never the body.
            if (text) {
                console.error(
                    JSON.stringify({
                        audit: 'mobile-security',
                        upstreamError: `GET ${path}`,
                        status: response.status,
                        bodyLength: text.length,
                    })
                );
            }
            throw new SbmApiError(
                redactToken(
                    `Mobile Security API GET ${path} failed: ${response.status} ${response.statusText}`.trim(),
                    token
                ),
                response.status,
                CALLER_CORRECTABLE_STATUS.has(response.status)
                    ? clientFacingMessage(text, token)
                    : undefined
            );
        }

        const text = await response.text();
        if (!text) return undefined;
        try {
            return JSON.parse(text) as unknown;
        } catch {
            throw new SbmContractError(
                `Mobile Security API GET ${path} returned a non-JSON body (${response.status})`
            );
        }
    }
}
