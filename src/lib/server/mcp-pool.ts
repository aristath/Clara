import { connectAllMCPServers, disconnectAllMCPServers, type MCPClientHandle } from "./mcp"
import type { MCPServerConfig } from "./settings"

/**
 * Process-lifetime pool for MCP server connections. Spawning the npx-based
 * servers (searxng, openmemory, …) costs multiple seconds per chat turn —
 * we only want to pay that once, not on every request.
 *
 * The pool keys on JSON.stringify(mcpServers). When the configuration
 * changes (settings save) the previous handles are torn down and a fresh
 * set is spawned on next access.
 */
type Entry = {
	key: string
	handles: MCPClientHandle[] | Promise<MCPClientHandle[]>
}

let current: Entry | null = null
let shutdownRegistered = false

function configKey(config: MCPServerConfig[]): string {
	return JSON.stringify(config ?? [])
}

function registerShutdown() {
	if (shutdownRegistered) return
	shutdownRegistered = true
	process.once("beforeExit", () => { void shutdownPool() })
	for (const sig of ["SIGINT", "SIGTERM"] as const) {
		// Catch the signal, await teardown so MCP child processes are reaped
		// before the parent exits. Without this, void shutdownPool() loses the
		// race against the default exit.
		process.once(sig, async () => {
			try { await shutdownPool() }
			catch (err) { console.error("MCP pool shutdown error:", err) }
			finally { process.exit(0) }
		})
	}
}

export async function getOrCreatePool(config: MCPServerConfig[]): Promise<MCPClientHandle[]> {
	registerShutdown()
	const key = configKey(config)

	if (current && current.key === key) {
		return await current.handles
	}

	if (current) {
		const prev = current
		// Best-effort teardown of old handles
		void Promise.resolve(prev.handles).then((h) => disconnectAllMCPServers(h))
	}

	const promise = connectAllMCPServers(config ?? [])
	current = { key, handles: promise }
	const handles = await promise
	if (current && current.key === key) current = { key, handles }
	return handles
}

export async function shutdownPool(): Promise<void> {
	if (!current) return
	const prev = current
	current = null
	const handles = await Promise.resolve(prev.handles)
	await disconnectAllMCPServers(handles)
}

// Test-only — reset state between tests
export function __resetPoolForTests() {
	current = null
}
