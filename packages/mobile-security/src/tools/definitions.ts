import { z } from 'zod';
import type { QueryValue } from '../clients/sbm.js';

/**
 * The read-only Mobile Security tool table. Each tool is a GET against the
 * SBM external API; friendly argument names are mapped to the API's query
 * keys in `request`. Sensitive endpoints (MDM / connector settings,
 * registration details, mark-email-sent) and every write are deliberately
 * absent.
 */
export interface ToolDef {
    name: string;
    description: string;
    schema: Record<string, z.ZodTypeAny>;
    /** Settings-style output: decode HTML entities in every string (see compactReadable). */
    readableText?: boolean;
    /** Path under /app/SBM and the query to send. */
    request(args: Record<string, unknown>): {
        path: string;
        query?: Record<string, QueryValue>;
    };
}

const DEFAULT_LIMIT = 20;
const MAX_LIMIT = 100;

const paging = {
    limit: z
        .number()
        .int()
        .min(1)
        .max(MAX_LIMIT)
        .optional()
        .describe(`Page size (1-${MAX_LIMIT}, default ${DEFAULT_LIMIT}).`),
    offset: z
        .number()
        .int()
        .min(0)
        .optional()
        .describe(
            'Number of items to skip. Use with limit to page; the result has hasMore.'
        ),
};

const pageQuery = (a: Record<string, unknown>) => ({
    limit: (a.limit as number | undefined) ?? DEFAULT_LIMIT,
    offset: a.offset as number | undefined,
});

const csv = (value: unknown): string | undefined =>
    Array.isArray(value) && value.length > 0 ? value.join(',') : undefined;

const seg = (value: unknown): string => encodeURIComponent(String(value));

const ISO_TIME = 'ISO 8601, e.g. 2025-01-31T22:00:00.000Z';

const deviceTypes = ['IPhone', 'Android_4_x', 'Android_work'] as const;
const alertSeverities = ['NONE', 'INFO', 'WARNING', 'CRITICAL'] as const;
const attackVectors = [
    'Application',
    'Cellular network',
    'OS Exploits',
    'WIFI network',
    'iOS profiles',
    'Device',
    'Text message',
    'Network Security',
    'Repeated Event',
    'File',
] as const;
const alertEvents = [
    'Detected',
    'Started',
    'Ended',
    'Compliant',
    'Noncompliant',
    'Policy changed',
    'Blocked',
    'Installed',
    'Removed',
    'Threat changed',
    'Enabled',
    'Disabled',
    'Active',
    'Inactive',
    'Disconnected',
    'Prevented',
    'Deleted',
    'Suspended',
    'Resumed',
    'Approved',
] as const;
const auditModules = [
    'Dashboard',
    'Device Management',
    'Admin Management',
    'Configuration',
    'Policy',
    'Devices',
    'Applications',
    'MARS Applications',
    'CVEs',
    'Audit',
    'Events and Alerts',
] as const;

// One string type, so a missing id reports "expected string, received
// undefined" rather than a two-branch invalid_union, and tools/list publishes
// `type: "string"`. Numbers are coerced, and one pair of surrounding double
// quotes is stripped because clients render a free-text box and users type
// them.
const idArg = (what: string) =>
    z
        .preprocess((value) => {
            if (typeof value === 'number') return String(value);
            if (typeof value === 'string') {
                return value.replace(/^"(.*)"$/s, '$1');
            }
            return value;
        }, z.string().min(1))
        .describe(`${what} Enter the bare value, without quotes.`);

const stateCodes = z
    .array(z.string().min(2).max(2))
    .max(20)
    .optional()
    .describe(
        'Device state codes. Active devices: ["AA","CO","UA","AC"]; user notified: ["AD","PN"]. Others: IN inserted, ES email sent, PA pending activation, DI disabled, DK disabled keepalive, UD unsupported, RM removed, PR provisioned, FA failed.'
    );
const groupIds = z
    .array(z.number().int())
    .max(50)
    .optional()
    .describe('Only devices in these group IDs (see list_groups).');

/** Alert filters shared by the alert list and aggregation endpoints. */
const alertFilters = {
    time_from: z
        .string()
        .optional()
        .describe(`Events updated at or after this time (${ISO_TIME}).`),
    time_to: z
        .string()
        .optional()
        .describe(`Events updated at or before this time (${ISO_TIME}).`),
    device_type: z.enum(deviceTypes).optional().describe('Device type.'),
    attack_vector: z.enum(attackVectors).optional().describe('Attack vector.'),
    event: z.enum(alertEvents).optional().describe('Exact event type.'),
    threat_factor: z
        .string()
        .optional()
        .describe(
            'Threat factor key(s), comma-separated, e.g. JAILBROKEN,ROOTED.'
        ),
    threat_factor_exclude: z
        .string()
        .optional()
        .describe('Threat factor key(s) to exclude, comma-separated.'),
    severity: z.enum(alertSeverities).optional().describe('Event severity.'),
    group_ids: z
        .array(z.number().int())
        .max(50)
        .optional()
        .describe('Only events of devices in these group IDs.'),
    device_id: z
        .number()
        .int()
        .optional()
        .describe('Only events of this device ID.'),
    device_email: z
        .string()
        .optional()
        .describe('Only events of the device with this user email.'),
    states: stateCodes,
};

function alertFilterQuery(
    a: Record<string, unknown>
): Record<string, QueryValue> {
    return {
        backend_last_updated__gte: a.time_from as string | undefined,
        backend_last_updated__lte: a.time_to as string | undefined,
        device_type: a.device_type as string | undefined,
        attack_vector: a.attack_vector as string | undefined,
        event: a.event as string | undefined,
        threat_factor: a.threat_factor as string | undefined,
        threat_factor_exclude: a.threat_factor_exclude as string | undefined,
        severity: a.severity as string | undefined,
        device__groups__in: csv(a.group_ids),
        device: a.device_id as number | undefined,
        device__email: a.device_email as string | undefined,
        state__in: csv(a.states),
    };
}

// The active-alerts endpoint has no exact-event filter.
// eslint-disable-next-line @typescript-eslint/no-unused-vars
const { event: _event, ...activeAlertFilters } = alertFilters;

const groupByValues = [
    'attack_vector',
    'device',
    'event',
    'policy_name',
    'severity',
    'threat_factors',
] as const;
const aggregationSchema = {
    group_by: z
        .enum(groupByValues)
        .describe(
            'Field to group the alerts by; returns distinct values with counts.'
        ),
    order: z
        .enum(['asc', 'desc'])
        .optional()
        .describe('Order by count (default per backend).'),
    ...paging,
    ...alertFilters,
};

const alertOrder = (extra: string) =>
    z
        .enum([
            'id',
            'backend_last_updated',
            'device',
            'attack_vector',
            'event',
            extra,
            '-id',
            '-backend_last_updated',
            '-device',
            '-attack_vector',
            '-event',
            `-${extra}`,
        ] as [string, ...string[]])
        .optional()
        .describe(
            'Sort field; prefix with - for descending. Default -backend_last_updated.'
        );

export const toolDefs: ToolDef[] = [
    // ---- Devices ----
    {
        name: 'list_devices',
        description:
            'List protected mobile devices with name, user email, groups, risk and status. Paginated (default 20). Filter by name, email, OS, risk level, state or group.',
        schema: {
            ...paging,
            order_by: z
                .enum([
                    'id',
                    'name',
                    'email',
                    'os_version',
                    'risk',
                    '-id',
                    '-name',
                    '-email',
                    '-os_version',
                    '-risk',
                ])
                .optional()
                .describe('Sort field; prefix with - for descending.'),
            id: z.number().int().optional().describe('Exact device serial ID.'),
            name: z.string().optional().describe('Exact device name.'),
            name_contains: z
                .string()
                .optional()
                .describe('Case-insensitive device-name substring.'),
            device_type: z
                .enum(deviceTypes)
                .optional()
                .describe('Device type.'),
            os: z
                .enum(['android', 'ios'])
                .optional()
                .describe('Operating system.'),
            version: z
                .string()
                .optional()
                .describe('OS version; use together with os.'),
            os_version_missing: z
                .boolean()
                .optional()
                .describe('true: only devices with no known OS version.'),
            email: z.string().optional().describe('User email.'),
            number: z.string().optional().describe('Device phone number.'),
            group_ids: groupIds,
            states: stateCodes,
            risk_levels: z
                .array(z.enum(['HI', 'MD', 'LW', 'NN']))
                .optional()
                .describe('Risk levels: HI high, MD medium, LW low, NN none.'),
        },
        request: (a) => ({
            path: '/external_api/v3/device/',
            query: {
                ...pageQuery(a),
                order_by: a.order_by as string | undefined,
                id: a.id as number | undefined,
                name: a.name as string | undefined,
                name__icontains: a.name_contains as string | undefined,
                device_type: a.device_type as string | undefined,
                os: a.os as string | undefined,
                version: a.version as string | undefined,
                os_version__isnull: a.os_version_missing as boolean | undefined,
                email: a.email as string | undefined,
                number: a.number as string | undefined,
                groups__in: csv(a.group_ids),
                state__in: csv(a.states),
                risk_level__in: csv(a.risk_levels),
            },
        }),
    },
    {
        name: 'get_device',
        description:
            'Get one device by its ID: user, groups, risk, status, policy and identifiers.',
        schema: { id: idArg('Device ID from list_devices.') },
        request: (a) => ({ path: `/external_api/v3/device/${seg(a.id)}/` }),
    },
    {
        name: 'list_device_statuses',
        description:
            'List device statuses and metadata: connection state, last seen, risk, OS and client version, model, MDM and groups. Paginated (default 20).',
        schema: { ...paging },
        request: (a) => ({
            path: '/external_api/v1/device_status/',
            query: pageQuery(a),
        }),
    },
    {
        name: 'get_device_status',
        description:
            'Get status and metadata of one device by its internal ID (internal_id from list_device_statuses).',
        schema: { id: idArg('Internal device ID.') },
        request: (a) => ({ path: `/external_api/device_status/${seg(a.id)}/` }),
    },

    // ---- Groups ----
    {
        name: 'list_groups',
        description:
            'List device groups (id, name, parent). Paginated (default 20).',
        schema: {
            ...paging,
            order_by: z
                .enum(['id', 'name', '-id', '-name'])
                .optional()
                .describe('Sort field; prefix with - for descending.'),
            id: z.number().int().optional().describe('Exact group ID.'),
            name: z.string().optional().describe('Exact group name.'),
        },
        request: (a) => ({
            path: '/external_api/v1/groups/',
            query: {
                ...pageQuery(a),
                order_by: a.order_by as string | undefined,
                id: a.id as number | undefined,
                name: a.name as string | undefined,
            },
        }),
    },
    {
        name: 'get_group',
        description: 'Get one device group by ID.',
        schema: { id: idArg('Group ID from list_groups.') },
        request: (a) => ({ path: `/external_api/v1/groups/${seg(a.id)}/` }),
    },

    // ---- Policies ----
    {
        name: 'list_policies',
        description: 'List security policies (name, comment, last updated).',
        schema: {},
        request: () => ({ path: '/external_api/v1/policy/' }),
    },
    {
        name: 'get_policy',
        description: 'Get basic info of one policy by ID.',
        schema: { id: idArg('Policy ID from list_policies.') },
        request: (a) => ({ path: `/external_api/v1/policy/${seg(a.id)}` }),
    },
    {
        name: 'get_policy_associated_groups',
        description:
            'List the device groups a policy is assigned to, by policy name.',
        schema: {
            policy_name: z
                .string()
                .min(1)
                .describe('Policy name from list_policies.'),
        },
        request: (a) => ({
            path: `/external_api/v1/policy/${seg(a.policy_name)}/associated_groups`,
        }),
    },
    {
        name: 'get_policy_configuration',
        readableText: true,
        description:
            'Get the full configuration JSON of one policy by ID. Can be large.',
        schema: { id: idArg('Policy ID from list_policies.') },
        request: (a) => ({
            path: `/external_api/v1/policy/${seg(a.id)}/configuration/`,
        }),
    },

    // ---- Settings ----
    {
        name: 'get_email_settings',
        readableText: true,
        description: 'Get the tenant email settings.',
        schema: {},
        request: () => ({ path: '/external_api/v1/email/' }),
    },
    {
        name: 'get_sms_settings',
        readableText: true,
        description: 'Get the tenant SMS settings.',
        schema: {},
        request: () => ({ path: '/external_api/v2/sms/' }),
    },
    {
        name: 'get_privacy_settings',
        readableText: true,
        description: 'Get the tenant privacy settings.',
        schema: {},
        request: () => ({ path: '/external_api/v1/privacy/' }),
    },
    {
        name: 'get_privileged_settings',
        readableText: true,
        description: 'Get the tenant privileged-access settings.',
        schema: {},
        request: () => ({ path: '/external_api/v1/privileged/' }),
    },

    // ---- Audit ----
    {
        name: 'list_audit_logs',
        description:
            'List dashboard administrative audit events, newest first. Paginated (default 20). Filter by time, admin user, module or severity.',
        schema: {
            ...paging,
            id: z.number().int().optional().describe('Exact audit event ID.'),
            time_from: z
                .string()
                .optional()
                .describe(`Events at or after this time (${ISO_TIME}).`),
            time_to: z
                .string()
                .optional()
                .describe(`Events at or before this time (${ISO_TIME}).`),
            severity: z
                .enum(['NN', 'IF', 'WN', 'HI'])
                .optional()
                .describe('NN none, IF info, WN warning, HI high.'),
            admin_user: z
                .string()
                .optional()
                .describe('Admin user, e.g. System.'),
            module: z
                .enum(auditModules)
                .optional()
                .describe('Dashboard module.'),
            category: z
                .string()
                .optional()
                .describe(
                    'Audit category, e.g. "Local Login". Use instead of module for a specific category.'
                ),
            search_text: z
                .string()
                .optional()
                .describe('Case-insensitive substring of the event data.'),
        },
        request: (a) => ({
            path: '/external_api/v3/audit/',
            query: {
                ...pageQuery(a),
                id: a.id as number | undefined,
                time__gte: a.time_from as string | undefined,
                time__lte: a.time_to as string | undefined,
                severity: a.severity as string | undefined,
                admin_user: a.admin_user as string | undefined,
                module: a.module as string | undefined,
                category: a.category as string | undefined,
                event_details_params__icontains: a.search_text as
                    | string
                    | undefined,
            },
        }),
    },

    // ---- Alerts ----
    {
        name: 'list_alerts',
        description:
            'List logged device events and alerts, including ones no longer active, newest first. Paginated (default 20). Filter by time, severity, attack vector, threat factor, device or group.',
        schema: {
            ...paging,
            order_by: alertOrder('threat_factor'),
            id: z.number().int().optional().describe('Exact event ID.'),
            ...alertFilters,
            details_contains: z
                .string()
                .optional()
                .describe('Case-insensitive substring of the event details.'),
        },
        request: (a) => ({
            path: '/external_api/v3/alert/',
            query: {
                ...pageQuery(a),
                order_by:
                    (a.order_by as string | undefined) ??
                    '-backend_last_updated',
                id: a.id as number | undefined,
                ...alertFilterQuery(a),
                details__icontains: a.details_contains as string | undefined,
            },
        }),
    },
    {
        name: 'list_active_alerts',
        description:
            "List the current active alerts that contribute to devices' risk levels (already grouped per device event). Paginated (default 20).",
        schema: {
            ...paging,
            order_by: alertOrder('severity'),
            id: z.number().int().optional().describe('Exact event ID.'),
            ...activeAlertFilters,
            details_contains: z
                .string()
                .optional()
                .describe('Case-insensitive substring of the event details.'),
        },
        request: (a) => ({
            path: '/external_api/v3/alert/events_groupby_active/',
            query: {
                ...pageQuery(a),
                order_by: a.order_by as string | undefined,
                id: a.id as number | undefined,
                ...alertFilterQuery(a),
                event: undefined,
                details__icontains: a.details_contains as string | undefined,
            },
        }),
    },
    {
        name: 'get_alert_history_aggregation',
        description:
            'Summarize historical alerts and events: distinct values of the chosen group_by field with counts (for example how many alerts per severity or attack vector).',
        schema: aggregationSchema,
        request: (a) => ({
            path: '/external_api/v3/alert/history_aggregation/',
            query: {
                ...pageQuery(a),
                group_by: a.group_by as string,
                order: a.order as string | undefined,
                ...alertFilterQuery(a),
            },
        }),
    },
    {
        name: 'get_active_alerts_aggregation',
        description:
            'Summarize currently active alerts: distinct values of the chosen group_by field with counts (for example active alerts per policy or threat factor).',
        schema: aggregationSchema,
        request: (a) => ({
            path: '/external_api/v3/alert/active_aggregation/',
            query: {
                ...pageQuery(a),
                group_by: a.group_by as string,
                order: a.order as string | undefined,
                ...alertFilterQuery(a),
            },
        }),
    },

    // ---- App analysis ----
    {
        name: 'get_app_analysis',
        description:
            'Get the full application data and risk (MARS) score of an app by its SHA-256 hash.',
        schema: {
            sha256: z
                .string()
                .regex(
                    /^[a-fA-F0-9]{64}$/,
                    'Expected a 64-character hex SHA-256'
                )
                .describe('SHA-256 hash of the application.'),
        },
        request: (a) => ({
            path: '/external_api/v1/app_analysis/get_app_data_by_hash',
            query: { sha256: a.sha256 as string },
        }),
    },

    // ---- CVE assessment ----
    {
        name: 'list_cve_os_versions',
        description:
            'List the OS versions in use on registered devices with their CVE list, CVE count and number of devices. Paginated (default 20).',
        schema: {
            ...paging,
            os: z.enum(['android', 'ios']).optional().describe('OS type.'),
            version: z
                .string()
                .optional()
                .describe('OS version, e.g. 9.0.0; use together with os.'),
            cve: z
                .string()
                .optional()
                .describe(
                    'Only OS versions affected by this CVE, e.g. CVE-2018-15835.'
                ),
        },
        request: (a) => ({
            path: '/external_api/v1/cve_assessment/os_versions/',
            query: {
                ...pageQuery(a),
                os: a.os as string | undefined,
                version: a.version as string | undefined,
                cves__name: a.cve as string | undefined,
            },
        }),
    },
    {
        name: 'list_cves',
        description:
            'List CVEs relevant to registered devices and the OS versions they affect. Paginated (default 20). Filter by CVE, minimum CVSS or affected device count.',
        schema: {
            ...paging,
            ordering: z
                .enum([
                    'cvss_v3',
                    'device_count',
                    'name',
                    '-cvss_v3',
                    '-device_count',
                    '-name',
                ])
                .optional()
                .describe('Sort field; prefix with - for descending.'),
            name: z
                .string()
                .optional()
                .describe('CVE name, e.g. CVE-2018-15835.'),
            min_device_count: z
                .number()
                .int()
                .min(0)
                .optional()
                .describe('Only CVEs affecting at least this many devices.'),
            min_cvss: z
                .number()
                .min(0)
                .max(10)
                .optional()
                .describe(
                    'Only CVEs with CVSS v3 score at or above this value.'
                ),
        },
        request: (a) => ({
            path: '/external_api/v1/cve_assessment/os_versions_cves/',
            query: {
                ...pageQuery(a),
                ordering: a.ordering as string | undefined,
                name: a.name as string | undefined,
                device_count__gte: a.min_device_count as number | undefined,
                cvss_v3__gte: a.min_cvss as number | undefined,
            },
        }),
    },
    {
        name: 'list_cve_devices',
        description:
            'List registered devices with the CVEs of their current OS version. Paginated (default 20). Filter by OS, version, name prefix, minimum CVSS or risk.',
        schema: {
            ...paging,
            ordering: z
                .enum([
                    'cvss_v3__max',
                    'devicestate__lastKeepAlive',
                    'id',
                    'devicerisk__risk_level_numeric',
                    '-cvss_v3__max',
                    '-devicestate__lastKeepAlive',
                    '-id',
                    '-devicerisk__risk_level_numeric',
                ])
                .optional()
                .describe('Sort field; prefix with - for descending.'),
            id: z.number().int().optional().describe('Device ID.'),
            name_starts_with: z
                .string()
                .optional()
                .describe('Device-name prefix.'),
            os: z.enum(['android', 'ios']).optional().describe('OS type.'),
            version: z
                .string()
                .optional()
                .describe('OS version, e.g. 13.0.0; use together with os.'),
            min_cvss: z
                .number()
                .min(0)
                .max(10)
                .optional()
                .describe(
                    'Only devices whose worst CVE CVSS v3 score is at or above this value.'
                ),
            risk_level: z
                .number()
                .optional()
                .describe(
                    'Numeric device risk level: 1 high, 0.6 medium, 0.3 low, 0 none.'
                ),
            last_seen_before: z
                .number()
                .int()
                .optional()
                .describe(
                    'Only devices last seen at or before this time, epoch milliseconds.'
                ),
        },
        request: (a) => ({
            path: '/external_api/v1/cve_assessment/os_versions_devices/',
            query: {
                ...pageQuery(a),
                ordering: a.ordering as string | undefined,
                id: a.id as number | undefined,
                name__startswith: a.name_starts_with as string | undefined,
                os_version__os: a.os as string | undefined,
                os_version__version: a.version as string | undefined,
                max_cvss_v3__gte: a.min_cvss as number | undefined,
                devicerisk__risk_level_numeric: a.risk_level as
                    | number
                    | undefined,
                device_state__lastKeepAlive__lte: a.last_seen_before as
                    | number
                    | undefined,
            },
        }),
    },
];
