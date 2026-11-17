import { McpClient, StreamableHttpTransport, createMcpToolName, mcpNamespace } from '@earendil-works/pi-mcp';
import { piInternal } from './pi.js';
import { toolAllowed } from './preferences.js';

// Reuse Pi's MCP transport and tool conversion, with only administrator-bound
// HTTP endpoints. No discovery or executable configuration from user folders.
export function remoteTools(servers, permitted, exposure = {}, permissions) {
  return api => {
    const clients = new Map();
    api.on('session_shutdown', async () => {
      await Promise.allSettled([...clients.values()].map(client => client.close()));
      clients.clear();
    });
    api.on('session_start', async (_event, ctx) => {
      const { createMcpToolDefinition } = await piInternal('./extensions/mcp/tools.js');
      await Promise.all(Object.entries(servers).map(async ([name, settings]) => {
        let opening;
        const connect = async () => {
          if (clients.get(name)?.connectionState === 'connected') return clients.get(name);
          if (opening) return opening;
          opening = (async () => {
            const client = new McpClient({ name: 'clara', version: '0.1.0', requestTimeoutMs: 2000 });
            await client.connect(new StreamableHttpTransport({ url: settings.url, headers: settings.headers }));
            clients.set(name, client); return client;
          })().finally(() => { opening = undefined; });
          return opening;
        };
        try {
          if (!/^https?:/.test(settings.url) || settings.command) throw new Error('Regular account MCP endpoints must be administrator-configured HTTP services.');
          const client = await connect();
          for (const tool of await client.listTools({ timeoutMs: 2000 })) {
            const toolName = createMcpToolName(name, tool.name);
            if(!toolAllowed(permissions,toolName))continue;
            permitted.add(toolName);
            api.registerTool(createMcpToolDefinition({ server: name, tool, name: toolName,
              exposure: exposure[toolName] === 'deferred' ? 'deferred' : 'direct', namespace: { name: mcpNamespace(name), aliases: [name], instructions: client.instructions },
              timeoutMs: 30000, getClient: connect,
            }));
          }
        } catch {
          ctx.ui.notify(`${name} is temporarily unavailable. Its data has been preserved; reload this idle chat to reconnect.`, 'warning');
        }
      }));
    });
  };
}
