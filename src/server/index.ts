import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { BrowserCoreEngine } from '../core/engine.js';
import { SERVER_VERSION } from '../shared/version.js';
import { ExtensionBridgeServer } from './bridge-server.js';
import { createBrowserMcpServer } from './mcp-server.js';
import { ensureDaemon, runThinStdioBridge } from './thin-client.js';

async function runDirectStdio(): Promise<void> {
  const bridge = new ExtensionBridgeServer();
  await bridge.start();

  const engine = new BrowserCoreEngine(bridge);
  const mcpServer = createBrowserMcpServer(engine, bridge);
  const transport = new StdioServerTransport();

  await mcpServer.connect(transport);
  console.error(`[mcp] Browser Baton v${SERVER_VERSION} running (direct stdio).`);

  let shuttingDown = false;
  const shutdown = async () => {
    if (shuttingDown) return;
    shuttingDown = true;
    await mcpServer.close().catch(() => {});
    await bridge.close().catch(() => {});
    process.exit(0);
  };

  process.on('SIGINT', () => void shutdown());
  process.on('SIGTERM', () => void shutdown());
}

async function main(): Promise<void> {
  if (
    process.env.BROWSER_BATON_DIRECT_STDIO === '1' ||
    process.argv.includes('--direct')
  ) {
    await runDirectStdio();
    return;
  }

  const conn = await ensureDaemon();
  console.error(
    `[mcp] Thin client v${SERVER_VERSION} connected to shared daemon on port ${conn.port}.`,
  );
  await runThinStdioBridge(conn);
}

main().catch((err) => {
  console.error('[mcp] Fatal error:', err);
  process.exit(1);
});
