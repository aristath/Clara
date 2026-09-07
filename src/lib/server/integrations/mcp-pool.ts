import type { MCPServerConfig } from "$lib/types/settings"
import { connectMCPServer, disconnectMCPServer, type MCPClientHandle } from "./mcp"

export type MCPConnectionStatus = "available" | "connecting" | "unavailable"
export type MCPFailureReason =
	| "authentication_failed"
	| "connection_refused"
	| "invalid_response"
	| "timeout"
	| "connection_failed"

export interface MCPServerState {
	name: string
	status: MCPConnectionStatus
	reason?: MCPFailureReason
	lastAttemptAt?: number
}

export interface MCPPoolLease {
	handles(): MCPClientHandle[]
	states(): MCPServerState[]
	ensureConnected(name: string): Promise<MCPClientHandle | null>
	release(): Promise<void>
}

interface Generation {
	config: MCPServerConfig
	operationalKey: string
	handle: MCPClientHandle | null
	connecting: Promise<MCPClientHandle | null> | null
	reason?: MCPFailureReason
	lastAttemptAt?: number
	refs: number
	retired: boolean
	closed: boolean
}

const current = new Map<string, Generation>()
const retired = new Set<Generation>()
let shutdownRegistered = false

function connectionKey(config: MCPServerConfig): string {
	const transport = config.transport ?? (config.url ? "http" : "stdio")
	return JSON.stringify(
		transport === "http" || transport === "http-adapter"
			? { name: config.name, transport, url: config.url, headers: config.headers }
			: { name: config.name, transport: "stdio", command: config.command, args: config.args, env: config.env },
	)
}

function registerShutdown() {
	if (shutdownRegistered) return
	shutdownRegistered = true
	process.once("beforeExit", () => {
		void shutdownPool()
	})
	for (const signal of ["SIGINT", "SIGTERM"] as const) {
		process.once(signal, () => {
			void (async () => {
				try {
					await shutdownPool()
				} catch (err) {
					console.error("MCP pool shutdown error:", err)
				} finally {
					process.exit(0)
				}
			})()
		})
	}
}

export async function acquireMcpPool(configs: MCPServerConfig[]): Promise<MCPPoolLease> {
	registerShutdown()
	const normalized = configs ?? []
	synchronize(normalized)
	const generations = new Map<string, Generation>()
	for (const config of normalized) {
		const generation = current.get(config.name)
		if (!generation) continue
		generation.refs += 1
		generations.set(config.name, generation)
	}
	await Promise.all([...generations.values()].map((generation) => connectGeneration(generation)))

	let released = false
	return {
		handles: () =>
			[...generations.values()].flatMap((generation) => (generation.handle ? [generation.handle] : [])),
		states: () => normalized.map((config) => stateFor(config.name, generations.get(config.name))),
		ensureConnected: async (name) => {
			const generation = generations.get(name)
			if (!generation) return null
			return await connectGeneration(generation, true)
		},
		release: async () => {
			if (released) return
			released = true
			await Promise.allSettled(
				[...generations.values()].map(async (generation) => {
					generation.refs = Math.max(0, generation.refs - 1)
					if (generation.retired && generation.refs === 0) await closeGeneration(generation)
				}),
			)
		},
	}
}

function synchronize(configs: MCPServerConfig[]): void {
	const configuredNames = new Set(configs.map((config) => config.name))
	for (const [name, generation] of current) {
		if (!configuredNames.has(name)) {
			current.delete(name)
			retireGeneration(generation)
		}
	}
	for (const config of configs) {
		const key = connectionKey(config)
		const existing = current.get(config.name)
		if (existing?.operationalKey === key) {
			existing.config = config
			continue
		}
		if (existing) retireGeneration(existing)
		current.set(config.name, {
			config,
			operationalKey: key,
			handle: null,
			connecting: null,
			refs: 0,
			retired: false,
			closed: false,
		})
	}
}

function retireGeneration(generation: Generation): void {
	generation.retired = true
	retired.add(generation)
	if (generation.refs === 0) {
		void closeGeneration(generation).catch((error) => console.error("MCP generation close failed:", error))
	}
}

async function connectGeneration(generation: Generation, retryUnavailable = false): Promise<MCPClientHandle | null> {
	if (generation.closed) return null
	if (generation.handle) return generation.handle
	if (generation.connecting) return await generation.connecting
	if (generation.reason && !retryUnavailable) return null

	generation.lastAttemptAt = Date.now()
	const attempt = connectMCPServer(generation.config)
		.then((handle) => {
			generation.handle = handle
			generation.reason = undefined
			handle.markUnhealthy = (reason: unknown) => {
				if (generation.handle !== handle) return
				generation.handle = null
				generation.reason = safeFailureReason(reason)
				void disconnectMCPServer(handle).catch((err) => console.error("MCP disconnect error:", err))
			}
			return handle
		})
		.catch((reason: unknown) => {
			generation.handle = null
			generation.reason = safeFailureReason(reason)
			return null
		})
		.finally(() => {
			generation.connecting = null
		})
	generation.connecting = attempt
	return await attempt
}

function stateFor(name: string, generation: Generation | undefined): MCPServerState {
	if (!generation) return { name, status: "unavailable", reason: "connection_failed" }
	if (generation.handle) return { name, status: "available", lastAttemptAt: generation.lastAttemptAt }
	if (generation.connecting) return { name, status: "connecting", lastAttemptAt: generation.lastAttemptAt }
	return {
		name,
		status: "unavailable",
		...(generation.reason ? { reason: generation.reason } : {}),
		...(generation.lastAttemptAt ? { lastAttemptAt: generation.lastAttemptAt } : {}),
	}
}

function safeFailureReason(reason: unknown): MCPFailureReason {
	const message = reason instanceof Error ? reason.message.toLocaleLowerCase() : String(reason).toLocaleLowerCase()
	if (/\b(401|403|auth|credential|token)\b/.test(message)) return "authentication_failed"
	if (/timed?\s*out|timeout/.test(message)) return "timeout"
	if (/econnrefused|connection refused/.test(message)) return "connection_refused"
	if (/invalid|parse|protocol|json/.test(message)) return "invalid_response"
	return "connection_failed"
}

async function closeGeneration(generation: Generation): Promise<void> {
	if (generation.closed) return
	generation.closed = true
	retired.delete(generation)
	const handle = generation.handle ?? (generation.connecting ? await generation.connecting : null)
	generation.handle = null
	if (handle) await disconnectMCPServer(handle)
}

export async function shutdownPool(): Promise<void> {
	const generations = new Set([...current.values(), ...retired])
	current.clear()
	retired.clear()
	await Promise.all([...generations].map(closeGeneration))
}

export async function __resetPoolForTests(): Promise<void> {
	await shutdownPool()
}
