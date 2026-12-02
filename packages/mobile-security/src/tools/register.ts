import {
    SessionContext,
    sessionLogLabel,
    toolError,
    McpErrorCode,
    classifyHttpStatus,
} from '@chkp/mcp-utils';
import type { CPMcpServer, ServerModule } from '@chkp/mcp-utils';
import type { MobileSecurityAPIManager } from '../api-manager.js';
import {
    assertBackendCredentials,
    MissingCredentialsError,
} from '../settings.js';
import { SbmApiError, SbmContractError } from '../clients/sbm.js';
import { compact, compactReadable, serialize } from './compact.js';
import {
    callerCorrectableFailureText,
    isTokenMintAuthRejection,
    modelSafeText,
    tokenMintAuthFailureText,
    regionNotAvailableText,
} from './errors.js';
import type { ToolDef } from './definitions.js';

/** Every tool is a read: idempotent, non-destructive. Never leave this empty (see the SDK's positional tool() overload). */
const READ_ANNOTATIONS = {
    readOnlyHint: true,
    destructiveHint: false,
    idempotentHint: true,
};

type ToolResult = ReturnType<typeof toolError>;

function textResult(text: string): ToolResult {
    return { content: [{ type: 'text', text }] } as ToolResult;
}

/**
 * One tool call end to end: credential check, request, compaction and error
 * sanitization. One structured audit line per call on stderr (stdout belongs
 * to the JSON-RPC stream); arguments are not logged.
 */
export async function runTool(
    def: ToolDef,
    serverModule: ServerModule,
    args: Record<string, unknown>,
    extra: unknown
): Promise<ToolResult> {
    const started = Date.now();
    let decision = 'executed';
    let result: ToolResult;
    let region: string | undefined;
    let forwardedToken = false;
    try {
        const settings = SessionContext.getSettings(serverModule, extra);
        region = (settings as { mobileRegion?: string }).mobileRegion;
        forwardedToken = Boolean(
            (settings as { cloudInfraToken?: string }).cloudInfraToken
        );
        // Checked at call time, never in Settings: initialize and tools/list
        // reach the server without credentials.
        assertBackendCredentials(
            settings as Parameters<typeof assertBackendCredentials>[0]
        );
        const api = SessionContext.getAPIManager(
            serverModule,
            extra
        ) as MobileSecurityAPIManager;
        const { path, query } = def.request(args);
        const raw = await api.sbm.get(path, query);
        result = textResult(
            serialize(def.readableText ? compactReadable(raw) : compact(raw))
        );
    } catch (error) {
        decision = 'error';
        // The full error stays on stderr for the operator; the model sees only
        // text we authored or the backend's correctable validation message.
        console.error(
            JSON.stringify({
                audit: 'mobile-security',
                tool: def.name,
                error: (error as Error).message,
            })
        );
        const notAvailable = regionNotAvailableText(
            error as Error,
            region,
            def.name
        );
        const mintRejected =
            !notAvailable && isTokenMintAuthRejection(error as Error);
        const message =
            notAvailable ??
            (mintRejected ? tokenMintAuthFailureText(def.name) : undefined) ??
            modelSafeText(error as Error, def.name) ??
            callerCorrectableFailureText(error as Error) ??
            (error instanceof SbmApiError
                ? `${def.name} failed: ${error.message}${error.authHintFor(forwardedToken) ? `. ${error.authHintFor(forwardedToken)}` : ''}`
                : `${def.name} failed: an internal error occurred. Check the server logs for details.`);
        if (notAvailable) {
            result = toolError(McpErrorCode.UPSTREAM_ERROR, message, {
                retryable: false,
            });
        } else if (mintRejected) {
            result = toolError(McpErrorCode.AUTH_FAILED, message);
        } else if (error instanceof MissingCredentialsError) {
            result = toolError(McpErrorCode.AUTH_FAILED, message);
        } else if (error instanceof SbmApiError) {
            const classified = classifyHttpStatus(error.status);
            result = toolError(classified.code, message, {
                upstreamStatus: error.status,
                retryable: classified.retryable,
            });
        } else if (error instanceof SbmContractError) {
            result = toolError(McpErrorCode.UPSTREAM_ERROR, message, {
                retryable: false,
            });
        } else {
            result = toolError(McpErrorCode.INTERNAL, message);
        }
    }
    console.error(
        JSON.stringify({
            audit: 'mobile-security',
            tool: def.name,
            decision,
            ms: Date.now() - started,
            session: sessionLogLabel(SessionContext.getSessionId(extra)),
        })
    );
    return result;
}

export function registerTools(
    server: CPMcpServer,
    serverModule: ServerModule,
    defs: ToolDef[]
): void {
    for (const def of defs) {
        server.tool(
            def.name,
            def.description,
            def.schema,
            READ_ANNOTATIONS,
            // args is validated by the SDK against the schema before we see it.
            (args: Record<string, unknown>, extra: unknown) =>
                runTool(def, serverModule, args, extra)
        );
    }
}
