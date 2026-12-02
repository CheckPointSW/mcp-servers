import { getHeaderValue } from '@chkp/mcp-utils';
import {
    Settings as BaseSettings,
    REGIONS,
    type Region,
} from '@chkp/quantum-infra';

/**
 * Settings for the Mobile Security MCP server.
 *
 * Hosted (Infinity Portal MCP Gateway): the gateway forwards the caller's
 * portal token on every tools/call as CLOUD-INFRA-TOKEN; it is sent unchanged
 * to the SBM external API behind the same gateway.
 * Local (stdio, primary): an account-level Infinity Portal API key (service
 * Mobile Security) - client id + secret key - is exchanged for a token by the
 * infra ExternalTokenManager (POST {gateway}/auth/external). The key's role
 * decides the API permissions.
 */

/**
 * Region codes Mobile Security accepts. Each is one of the infra region codes
 * (`Region`), whose gateway the infra Settings resolves, so no gateway table
 * is kept here. These are the customer regions shown in messages and docs.
 */
export const MOBILE_REGIONS = Object.freeze([
    'EU',
    'US',
    'AU',
    'CA',
    'UK',
    'IN',
    'AE',
] as const satisfies readonly Region[]);

export type MobileRegion = (typeof MOBILE_REGIONS)[number];

/** Friendly names for messages. */
export const MOBILE_REGION_NAMES: Readonly<Record<MobileRegion, string>> =
    Object.freeze({
        EU: 'Europe',
        US: 'United States',
        AU: 'Australia',
        CA: 'Canada',
        UK: 'United Kingdom',
        IN: 'India',
        AE: 'UAE',
    });

/**
 * Friendly names for infra regions that are not customer regions (never
 * listed in errors or docs), used only in the "not yet available" message.
 */
export const OTHER_REGION_NAMES: Readonly<Record<string, string>> =
    Object.freeze({ JP: 'Japan' });

/**
 * Regions where Mobile Security is not yet deployed. Maintainers: remove a code
 * here once the service is deployed there (the published Swagger lists only
 * EU, US, AU, CA and UK; IN and AE are to be confirmed with the Mobile team).
 * JP is an infra region, so a JP pod can resolve to it, but it is not a
 * customer region and stays out of MOBILE_REGIONS.
 */
export const REGIONS_NOT_YET_AVAILABLE: ReadonlySet<string> = new Set([
    'IN',
    'AE',
    'JP',
]);

/** A region code, or a validated custom gateway origin. */
export type ResolvedRegion = Region | { gatewayUrl: string };

const REGION_ALIASES: Readonly<Record<string, MobileRegion>> = Object.freeze({
    europe: 'EU',
    'united states': 'US',
    'united states of america': 'US',
    usa: 'US',
    america: 'US',
    australia: 'AU',
    canada: 'CA',
    'united kingdom': 'UK',
    'great britain': 'UK',
    gb: 'UK',
    india: 'IN',
    uae: 'AE',
    'united arab emirates': 'AE',
});

const REGION_CHOICES =
    'Europe (EU), United States (US), Australia (AU), Canada (CA), ' +
    'United Kingdom (UK), India (IN), UAE (AE), or a full gateway URL ' +
    '(https://...)';

const REGION_HINT = 'Use the name or the code, e.g. Europe or EU.';

/**
 * Map a region code, friendly name (case-insensitive, trimmed) or full gateway
 * URL to a region code or a validated gateway. There is no default: blank or
 * unknown values fail with the list of valid choices.
 */
export function resolveRegion(input?: string): ResolvedRegion {
    const raw = (input ?? '').trim();
    // http:// is routed here too so validateGatewayUrl rejects it clearly.
    if (/^https?:\/\//i.test(raw)) {
        return { gatewayUrl: validateGatewayUrl(raw) };
    }
    const key = raw.toLowerCase().replace(/[\s_-]+/g, ' ');
    if (key === '') {
        throw new Error(
            `Region is required - expected one of: ${REGION_CHOICES}. ${REGION_HINT}`
        );
    }
    const code = key.toUpperCase();
    if ((REGIONS as readonly string[]).includes(code)) {
        return code as Region;
    }
    const alias = REGION_ALIASES[key];
    if (alias) return alias;
    throw new Error(
        `Invalid region '${input}' - expected one of: ${REGION_CHOICES}. ${REGION_HINT}`
    );
}

/** Hosts the portal token may be sent to. The token is tenant-scoped and must never leave Check Point. */
const GATEWAY_HOST_SUFFIX = '.checkpoint.com';

export function validateGatewayUrl(url: string): string {
    let parsed: URL;
    try {
        parsed = new URL(url);
    } catch {
        throw new Error(
            `Invalid gateway URL '${url}' - expected a full origin, e.g. https://cloudinfra-gw.portal.checkpoint.com`
        );
    }
    if (parsed.protocol !== 'https:') {
        throw new Error(
            `Invalid gateway URL '${url}' - only https is allowed (the Infinity Portal token is sent to this host)`
        );
    }
    if (!parsed.hostname.endsWith(GATEWAY_HOST_SUFFIX)) {
        throw new Error(
            `Invalid gateway URL '${url}' - host must be under ${GATEWAY_HOST_SUFFIX}`
        );
    }
    return parsed.origin;
}

export type MissingSetting =
    | 'MOBILE_CLIENT_ID'
    | 'MOBILE_SECRET_KEY'
    | 'MOBILE_REGION';

const joinNames = (names: readonly string[]): string =>
    names.length < 2
        ? names.join('')
        : `${names.slice(0, -1).join(', ')} and ${names[names.length - 1]}`;

/**
 * Local configuration failure: no upstream text or credential values. Its
 * text is authored here, so it is safe to show the model. It names only what
 * is missing, and lists the regions only when the region is among them.
 */
export class MissingCredentialsError extends Error {
    readonly safeForModel = true;
    constructor(
        readonly remote: boolean,
        readonly missing: readonly MissingSetting[] = [
            'MOBILE_CLIENT_ID',
            'MOBILE_SECRET_KEY',
            'MOBILE_REGION',
        ]
    ) {
        super(MissingCredentialsError.messageFor(remote, missing));
        this.name = 'MissingCredentialsError';
    }

    private static messageFor(
        remote: boolean,
        missing: readonly MissingSetting[]
    ): string {
        const where = remote
            ? 'MCP server configuration'
            : 'MCP launch environment';
        const regionMissing = missing.includes('MOBILE_REGION');
        const regionList = `MOBILE_REGION must be one of: ${REGION_CHOICES}. ${REGION_HINT}`;
        const credentials = missing.filter((m) => m !== 'MOBILE_REGION');

        if (credentials.length === 0) {
            return `Missing region. ${regionList} Set it in the ${where} and reconnect.`;
        }
        const copy = joinNames(
            credentials.map((m) =>
                m === 'MOBILE_CLIENT_ID' ? 'Client ID' : 'Secret Key'
            )
        );
        const tail = regionMissing ? ` ${regionList}` : '';
        if (remote) {
            return `Remote session has no API credentials. Reconnect authentication so the CLOUD_INFRA_TOKEN is forwarded; if it persists, ask the operator to check credential forwarding. Alternatively set ${joinNames(missing)} in the ${where} (copy the ${copy} from the Infinity Portal API key).${tail}`;
        }
        const them = missing.length === 1 ? 'it' : 'them';
        return `Missing ${joinNames(missing)}. Set ${them} in the ${where} (copy the ${copy} from the Infinity Portal API key) and reconnect.${tail}`;
    }

    toModelText(toolName: string): string {
        return `${toolName} failed: ${this.message}`;
    }
}

/**
 * Presence only; validity and permissions remain backend decisions. There is
 * no default region, so every call needs one, with a forwarded portal token or
 * with client credentials. Each setting is checked independently.
 */
export function assertBackendCredentials(settings: Settings): void {
    const missing: MissingSetting[] = [];
    if (!settings.cloudInfraToken) {
        if (!settings.clientId) missing.push('MOBILE_CLIENT_ID');
        if (!settings.secretKey) missing.push('MOBILE_SECRET_KEY');
    }
    if (!settings.regionConfigured) missing.push('MOBILE_REGION');
    if (missing.length > 0) {
        throw new MissingCredentialsError(settings.isRemoteSession, missing);
    }
}

export class Settings extends BaseSettings {
    /** Only the region may mix with operator values in HTTP sessions. */
    static override readonly basicKeys: readonly string[] = ['MOBILE-REGION'];
    /** Every HTTP caller supplies its own credentials, including headerless sessions. */
    static readonly operatorSettingsOverHttp = false;

    /** Non-secret input and resolved-property names that debug output may print. */
    static override readonly debugLoggableKeys: readonly string[] = [
        ...BaseSettings.debugLoggableKeys,
        'mobile-region',
        'is-remote-session',
    ];

    /** Deployment defaults with no caller-header equivalent, recorded by fromArgs. */
    private static processDefaults: { region: string } | undefined;

    /** Region code; undefined when none was chosen or a gateway URL was given. */
    readonly mobileRegion: Region | undefined;
    /** Custom gateway origin, when MOBILE_REGION was a full URL. */
    readonly customGatewayUrl: string | undefined;
    /** Whether the user chose a region or gateway (there is no default). */
    get regionConfigured(): boolean {
        return (
            this.mobileRegion !== undefined ||
            this.customGatewayUrl !== undefined
        );
    }
    /** Used only for caller-appropriate configuration guidance, not authorization. */
    readonly isRemoteSession: boolean;

    constructor({
        clientId,
        secretKey,
        region,
        cloudInfraToken,
        isRemoteSession = false,
    }: {
        clientId?: string;
        secretKey?: string;
        region?: string;
        cloudInfraToken?: string;
        isRemoteSession?: boolean;
    } = {}) {
        const resolved = region?.trim() ? resolveRegion(region) : undefined;
        const customGatewayUrl =
            typeof resolved === 'object' ? resolved.gatewayUrl : undefined;
        const mobileRegion =
            typeof resolved === 'string' ? resolved : undefined;

        super({
            clientId,
            secretKey,
            // No region chosen: the base falls back to its EU gateway, which
            // only keeps the forwarded-token (hosted) path working; client
            // credentials are refused at call time by assertBackendCredentials.
            // The base resolves the gateway for a region code, or takes the
            // validated custom gateway; one host serves both the token mint
            // (ExternalTokenManager reads getCloudInfraGateway()) and API calls.
            region: mobileRegion,
            gatewayUrl: customGatewayUrl,
            // The caller's portal token, forwarded by the MCP hosting layer.
            // It is the caller's identity, never a key held by this process.
            cloudInfraToken: cloudInfraToken || undefined,
        });

        this.mobileRegion = mobileRegion;
        this.customGatewayUrl = customGatewayUrl;
        this.isRemoteSession = isRemoteSession;
    }

    // Signature fixed by the base class: the launcher hands us commander's
    // parsed options object, which the framework types as `any`.
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    static override fromArgs(options: any): Settings {
        // In Check Point hosting the pod's own gateway (CLOUDINFRA_HOST) is
        // the region signal; every infra region it yields is kept (including
        // STG). An unknown gateway host yields none, and the call then fails
        // with "region required" instead of reaching another region.
        const hostedRegion = BaseSettings.hostedRegion(process.env);
        const settings = new Settings({
            clientId: options.clientId ?? process.env.MOBILE_CLIENT_ID,
            secretKey: options.secretKey ?? process.env.MOBILE_SECRET_KEY,
            region: options.region ?? process.env.MOBILE_REGION ?? hostedRegion,
            cloudInfraToken:
                options.cloudInfraToken ?? process.env.CLOUD_INFRA_TOKEN,
        });
        Settings.processDefaults = {
            region: settings.customGatewayUrl ?? settings.mobileRegion ?? '',
        };
        return settings;
    }

    static override fromHeaders(
        headers: Record<string, string | string[]>
    ): Settings {
        const headerRegion = getHeaderValue(headers, 'MOBILE-REGION');
        // A per-request header must not be able to redirect the tenant's
        // token to another host, so it may name a region but not a gateway.
        if (headerRegion && /^https?:\/\//i.test(headerRegion.trim())) {
            throw new Error(
                'MOBILE-REGION header must be a region name or code, not a gateway URL'
            );
        }
        return new Settings({
            isRemoteSession: true,
            clientId: getHeaderValue(headers, 'MOBILE-CLIENT-ID'),
            secretKey: getHeaderValue(headers, 'MOBILE-SECRET-KEY'),
            region: headerRegion ?? Settings.processDefaults?.region,
            // Forwarded per tools/call. Safe to accept per request: it is a
            // credential for OUR fixed gateway and cannot redirect anything;
            // a bad one just fails auth upstream.
            cloudInfraToken: getHeaderValue(headers, 'CLOUD-INFRA-TOKEN'),
        });
    }
}
