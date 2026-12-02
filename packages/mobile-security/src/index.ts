#!/usr/bin/env node

import {
    createMcpServer,
    launchMCPServer,
    createServerModule,
} from '@chkp/mcp-utils';
import { join, dirname } from 'path';
import { fileURLToPath } from 'url';
import { MobileSecurityAPIManager } from './api-manager.js';
import { Settings } from './settings.js';
import { registerTools } from './tools/register.js';
import { toolDefs } from './tools/definitions.js';

const { server, pkg } = createMcpServer(import.meta.url, {
    description:
        'MCP server for Check Point Mobile Security: query devices, groups, policies, alerts, audit logs and CVE exposure (read-only)',
});

const serverModule = createServerModule(
    server,
    Settings,
    pkg,
    MobileSecurityAPIManager
);

registerTools(server, serverModule, toolDefs);

export { server };

const main = async () => {
    await launchMCPServer(
        join(dirname(fileURLToPath(import.meta.url)), 'server-config.json'),
        serverModule
    );
};

main().catch((error) => {
    console.error('Fatal error in main():', error);
    process.exit(1);
});
