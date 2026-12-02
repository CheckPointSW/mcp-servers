import {
    AUTH_FAILED_HINT,
    SbmApiError,
    SbmContractError,
} from '../clients/sbm.js';
import {
    MOBILE_REGION_NAMES,
    OTHER_REGION_NAMES,
    REGIONS_NOT_YET_AVAILABLE,
    type MobileRegion,
} from '../settings.js';

const NETWORK_ERROR_CODES = new Set([
    'ENOTFOUND',
    'EAI_AGAIN',
    'ECONNREFUSED',
    'ECONNRESET',
    'ETIMEDOUT',
    'EHOSTUNREACH',
    'ENETUNREACH',
    'UND_ERR_CONNECT_TIMEOUT',
]);
const GATEWAY_MISSING_STATUS = new Set([404, 502, 503]);

/** fetch() failed before any response: DNS, connect or timeout. */
function isNetworkError(error: Error): boolean {
    if (error.name === 'TimeoutError') return true;
    if (!(error instanceof TypeError)) return false;
    const code = (error as { cause?: { code?: string } }).cause?.code;
    return code === undefined || NETWORK_ERROR_CODES.has(code);
}

/** The infra token manager reports the status in its message text. */
function isTokenMintGatewayMissing(error: Error): boolean {
    return /Failed to get auth token:.*\((404|502|503)\)/.test(error.message);
}

/** The key exchange itself was rejected (infra reports the status in its message). */
export function isTokenMintAuthRejection(error: Error): boolean {
    return /Failed to get auth token:.*\(401\)/.test(error.message);
}

export function tokenMintAuthFailureText(toolName: string): string {
    return `${toolName} failed: the API key was rejected. ${AUTH_FAILED_HINT}`;
}

/**
 * For a region where Mobile Security is not yet deployed: the authored message
 * when the failure looks like "nothing is there" (network/DNS/connect error or
 * a 404/502/503 from the gateway). Undefined for any other failure.
 */
export function regionNotAvailableText(
    error: Error,
    region: string | undefined,
    toolName: string
): string | undefined {
    if (!region || !REGIONS_NOT_YET_AVAILABLE.has(region)) return undefined;
    const looksMissing =
        error instanceof SbmApiError
            ? GATEWAY_MISSING_STATUS.has(error.status)
            : !(error instanceof SbmContractError) &&
              (isNetworkError(error) || isTokenMintGatewayMissing(error));
    if (!looksMissing) return undefined;
    const name =
        MOBILE_REGION_NAMES[region as MobileRegion] ??
        OTHER_REGION_NAMES[region] ??
        region;
    return `${toolName} failed: Mobile Security is not yet available in region ${name}. Choose another region, or set MOBILE_REGION to a full gateway URL if instructed by Check Point.`;
}

/**
 * An error that authored its own model-facing text (structural, so a client
 * can opt in). Setting `safeForModel` asserts the message holds no auth
 * diagnostics, internal hostnames or stack traces.
 */
interface ModelSafeError {
    readonly safeForModel?: boolean;
    toModelText?(toolName: string): string;
}

export function modelSafeText(
    error: Error,
    toolName: string
): string | undefined {
    const candidate = error as unknown as ModelSafeError;
    if (candidate.safeForModel !== true) return undefined;
    return typeof candidate.toModelText === 'function'
        ? candidate.toModelText(toolName)
        : error.message;
}

/**
 * Text the model may see for a caller-correctable rejection (bad filter,
 * unknown id), or undefined for everything else (which stays generic).
 */
export function callerCorrectableFailureText(error: Error): string | undefined {
    if (!(error instanceof SbmApiError) || !error.isCallerCorrectable) {
        return undefined;
    }
    return `${error.toModelText()}. The request was rejected by the backend; fix the arguments and try again.`;
}

export { SbmApiError, SbmContractError };
