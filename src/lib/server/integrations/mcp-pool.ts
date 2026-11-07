import { randomUUID } from "node:crypto"
import type { MCPServerConfig } from "$lib/types/settings"
import type { MCPClientHandle } from "./mcp"
import { mcpQuery, mcpQueryAsync, mcpGenerationIds } from "./mcp-engine"

export type MCPConnectionStatus = "available" | "connecting" | "unavailable"
export type MCPFailureReason =
	"authentication_failed" | "connection_refused" | "invalid_response" | "timeout" | "connection_failed"
export interface MCPServerState {
	name: string
	status: MCPConnectionStatus
	reason?: MCPFailureReason
	lastAttemptAt?: number
}
export interface MCPPoolLease {
	handles(): MCPClientHandle[]
	states(): MCPServerState[]
	ensureConnected(
		name: string,
		options?: { wait?: boolean; signal?: AbortSignal; timeoutMs?: number },
	): Promise<MCPClientHandle | null>
	release(): Promise<void>
}
export interface AcquireMcpPoolOptions {
	waitForInitial?: boolean
	signal?: AbortSignal
}
interface Snapshot {
	handles: MCPClientHandle[]
	states: MCPServerState[]
}
const handles = new Map<string, MCPClientHandle>()
function pruneHandles(): void {
	const known = mcpGenerationIds()
	for (const generation of handles.keys()) if (!known.has(generation)) handles.delete(generation)
}
export function mcpHandleIdentity(handle: MCPClientHandle): MCPClientHandle {
	if (!handle.generation) return handle
	const previous = handles.get(handle.generation)
	if (previous && previous.id === handle.id) return previous
	handles.set(handle.generation, handle)
	return handle
}
export function reconcileMcpPool(configs: MCPServerConfig[]): void {
	mcpQuery("reconcile", { configs: configs ?? [] })
	pruneHandles()
}
export async function acquireMcpPool(
	configs: MCPServerConfig[],
	options: AcquireMcpPoolOptions = {},
): Promise<MCPPoolLease> {
	const id = randomUUID()
	mcpQuery("acquire", { id, configs: configs ?? [] })
	if (options.waitForInitial !== false && !options.signal?.aborted)
		await mcpQueryAsync("initial", { id }, options.signal)
	return poolLease(id)
}

/** Keep a selected connection alive through tool-result publication and repair. */
export function retainMcpGeneration(generation: string): MCPPoolLease {
	const id = randomUUID()
	mcpQuery("retain-generation", { id, generation })
	return poolLease(id)
}

function poolLease(id: string): MCPPoolLease {
	const snapshot = () => {
		const value = mcpQuery<Snapshot>("snapshot", { id })
		pruneHandles()
		return value
	}
	return {
		handles: () => snapshot().handles.map(mcpHandleIdentity),
		states: () => snapshot().states,
		ensureConnected: async (name, options) => {
			if (options?.signal?.aborted) return null
			const handle = await mcpQueryAsync<MCPClientHandle | null>(
				"ensure",
				{ id, name, wait: options?.wait ?? false, timeoutMs: options?.timeoutMs },
				options?.signal,
			)
			pruneHandles()
			return handle ? mcpHandleIdentity(handle) : null
		},
		release: async () => {
			await mcpQueryAsync<void>("release", { id })
			pruneHandles()
		},
	}
}
export async function shutdownPool(): Promise<void> {
	await mcpQueryAsync("shutdown")
	handles.clear()
}
