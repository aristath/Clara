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
	ensureConnected(name: string, options?: { wait?: boolean; signal?: AbortSignal }): Promise<MCPClientHandle | null>
	release(): Promise<void>
}

export interface AcquireMcpPoolOptions {
	waitForInitial?: boolean
	signal?: AbortSignal
}

interface Generation {
	config: MCPServerConfig
	operationalKey: string
	handle: MCPClientHandle | null
	connecting: Promise<MCPClientHandle | null> | null
	retryTimer: ReturnType<typeof setTimeout> | null
	retryAttempt: number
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

export async function acquireMcpPool(
	configs: MCPServerConfig[],
	options: AcquireMcpPoolOptions = {},
): Promise<MCPPoolLease> {
	registerShutdown()
	const normalized = configs ?? []
	reconcileMcpPool(normalized)
	const generations = new Map<string, Generation>()
	for (const config of normalized) {
		const generation = current.get(config.name)
		if (!generation) continue
		generation.refs += 1
		generations.set(config.name, generation)
	}
	if (options.waitForInitial !== false) {
		await Promise.all(
			[...generations.values()].map((generation) => awaitConnectionAttempt(generation, options.signal)),
		)
	}

	let released = false
	return {
		handles: () =>
			[...generations.values()].flatMap((generation) => (generation.handle ? [generation.handle] : [])),
		states: () => normalized.map((config) => stateFor(config.name, generations.get(config.name))),
		ensureConnected: async (name, options) => {
			const generation = generations.get(name)
			if (!generation) return null
			if (!options?.wait) return await connectGeneration(generation, true)
			return await waitForConnected(generation, options.signal)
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

async function waitForConnected(generation: Generation, signal?: AbortSignal): Promise<MCPClientHandle | null> {
	for (;;) {
		if (signal?.aborted || generation.closed || generation.retired) return null
		const handle = await awaitConnectionAttempt(generation, signal)
		if (handle) return handle
		if (signal?.aborted) return null
		await new Promise<void>((resolve) => {
			function done() {
				clearTimeout(timer)
				signal?.removeEventListener("abort", done)
				resolve()
			}
			const timer = setTimeout(done, 250)
			signal?.addEventListener("abort", done, { once: true })
		})
	}
}

/** Stop awaiting a shared pool connection when this caller is cancelled; the pool keeps supervising it. */
async function awaitConnectionAttempt(generation: Generation, signal?: AbortSignal): Promise<MCPClientHandle | null> {
	if (!signal) return await connectGeneration(generation)
	if (signal.aborted) return null
	const attempt = connectGeneration(generation)
	return await new Promise<MCPClientHandle | null>((resolve) => {
		let settled = false
		const finish = (value: MCPClientHandle | null) => {
			if (settled) return
			settled = true
			signal.removeEventListener("abort", aborted)
			resolve(value)
		}
		const aborted = () => finish(null)
		signal.addEventListener("abort", aborted, { once: true })
		void attempt.then(finish)
	})
}

/** Keep every configured MCP server connected independently of assistant runs. */
export function reconcileMcpPool(configs: MCPServerConfig[]): void {
	registerShutdown()
	synchronize(configs ?? [])
	for (const generation of current.values()) void connectGeneration(generation)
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
			retryTimer: null,
			retryAttempt: 0,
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
	if (generation.retryTimer && !retryUnavailable) return null
	if (generation.retryTimer) {
		clearTimeout(generation.retryTimer)
		generation.retryTimer = null
	}

	generation.lastAttemptAt = Date.now()
	const attempt = connectMCPServer(generation.config)
		.then((handle) => {
			generation.handle = handle
			generation.reason = undefined
			generation.retryAttempt = 0
			handle.markUnhealthy = (reason: unknown) => {
				if (generation.handle !== handle) return
				generation.handle = null
				generation.reason = safeFailureReason(reason)
				void disconnectMCPServer(handle).catch((err) => console.error("MCP disconnect error:", err))
				scheduleReconnect(generation)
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
			if (!generation.handle) scheduleReconnect(generation)
		})
	generation.connecting = attempt
	return await attempt
}

function scheduleReconnect(generation: Generation): void {
	if (generation.closed || generation.retired || generation.retryTimer || generation.connecting) return
	const delays = [1_000, 2_000, 5_000, 10_000, 30_000]
	const delay = delays[Math.min(generation.retryAttempt, delays.length - 1)]
	generation.retryAttempt += 1
	generation.retryTimer = setTimeout(() => {
		generation.retryTimer = null
		void connectGeneration(generation, true)
	}, delay)
	generation.retryTimer.unref?.()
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
	if (generation.retryTimer) clearTimeout(generation.retryTimer)
	generation.retryTimer = null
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
