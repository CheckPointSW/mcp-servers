import { ExternalTokenManager } from '@chkp/quantum-infra';
import { Settings } from './settings.js';
import { SbmClient } from './clients/sbm.js';

/**
 * Token source for the SBM client. Hosted (Infinity Portal MCP Gateway): the
 * gateway forwards the caller's portal token per tools/call as
 * CLOUD-INFRA-TOKEN; it is sent unchanged to the fixed gateway host, never
 * refreshed here, and a stale one surfaces as the backend's 401. Otherwise the
 * account-level service key is exchanged (POST {gateway}/auth/external) and
 * cached and refreshed by the infra manager.
 */
export function buildTokenManager(
    settings: Settings
): Pick<ExternalTokenManager, 'getToken'> {
    // The forwarded token wins over configured keys: it is THIS session's
    // caller, while keys can arrive from the process env. Keys-first would make
    // every hosted caller act as the operator's identity.
    const token = settings.cloudInfraToken;
    if (token) return { getToken: async () => token };
    return new ExternalTokenManager(settings);
}

/** Facade over the backend clients, sharing one token manager. */
export class MobileSecurityAPIManager {
    /** Mobile Security (SBM) external API. */
    readonly sbm: SbmClient;

    constructor(settings: Settings) {
        this.sbm = new SbmClient(
            settings.getCloudInfraGateway(),
            buildTokenManager(settings)
        );
    }

    static create(settings: Settings): MobileSecurityAPIManager {
        return new MobileSecurityAPIManager(settings);
    }
}
