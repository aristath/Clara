import OpenAI from "openai"
import { Agent, fetch as undiciFetch } from "undici"
import { errorMessage, modelCapabilitiesFor, type ModelCapabilities } from "@clara/shared"
import { withModelTemplates } from "../chat/model-templates"

export interface LLMHealth {
	ok: boolean
	models?: string[]
	modelContexts?: Record<string, number>
	modelCapabilities?: Record<string, ModelCapabilities>
	error?: string
}

const MODEL_CONTEXT_WINDOW_CACHE_TTL_MS = 60_000
const MODEL_CONTEXT_DISCOVERY_TIMEOUT_MS = 2_000
const LLM_IDLE_TIMEOUT_MS = 30 * 60 * 1000
// The SDK request timeout does not override Node fetch's five-minute idle limit.
// Keep this dispatcher scoped to model traffic, including queued SSE responses.
const llmDispatcher = new Agent({
	bodyTimeout: LLM_IDLE_TIMEOUT_MS,
	headersTimeout: LLM_IDLE_TIMEOUT_MS,
})

interface CachedModelContextWindow {
	value: number
	expiresAt: number
}

interface RouterModelContexts {
	contexts: Record<string, number>
	capabilities: Record<string, ModelCapabilities>
	complete: boolean
}

const modelContextWindowCache = new Map<string, CachedModelContextWindow>()

export function createLLMClient(baseUrl?: string, apiKey?: string) {
	return new OpenAI({
		baseURL: baseUrl ?? process.env.LLM_BASE_URL ?? "http://localhost:8080/v1",
		apiKey: apiKey ?? process.env.LLM_API_KEY ?? "local",
		timeout: llmTimeoutMs(),
		fetch: (async (url: Parameters<typeof globalThis.fetch>[0], init?: RequestInit) => {
			const address = typeof url === "string" ? url : url instanceof URL ? url.href : url.url
			if (typeof init?.body === "string" && address.includes("/chat/completions")) {
				init = { ...init, body: JSON.stringify(withModelTemplates(JSON.parse(init.body) as object)) }
			}
			return undiciFetch(url as Parameters<typeof undiciFetch>[0], init as Parameters<typeof undiciFetch>[1])
		}) as unknown as typeof globalThis.fetch,
		fetchOptions: { dispatcher: llmDispatcher },
	})
}

function llmTimeoutMs(): number {
	const raw = process.env.CLARA_LLM_TIMEOUT_MS
	if (!raw) return 30 * 60 * 1000
	const parsed = Number.parseInt(raw, 10)
	return Number.isFinite(parsed) && parsed > 0 ? parsed : 30 * 60 * 1000
}

export async function checkLLMHealth(baseUrl?: string, apiKey?: string, timeoutMs = 2000): Promise<LLMHealth> {
	const client = createLLMClient(baseUrl, apiKey)
	const controller = new AbortController()
	const timer = setTimeout(() => controller.abort(), timeoutMs)
	try {
		const list = await client.models.list({ signal: controller.signal })
		const discovered = await fetchRouterModelContexts(baseUrl, apiKey, controller.signal)
		return {
			ok: true,
			models: list.data.map((m) => m.id),
			...(discovered ? { modelContexts: discovered.contexts, modelCapabilities: discovered.capabilities } : {}),
		}
	} catch (err: unknown) {
		// Slow / down LLM shouldn't block page load — return empty so the
		// settings UI still renders. The user can re-open settings to retry.
		return { ok: false, error: errorMessage(err) }
	} finally {
		clearTimeout(timer)
	}
}

export async function fetchModelContextWindow(
	baseUrl: string | undefined,
	apiKey: string | undefined,
	model: string,
	signal: AbortSignal,
	timeoutMs = MODEL_CONTEXT_DISCOVERY_TIMEOUT_MS,
): Promise<number | undefined> {
	const timeoutSignal = AbortSignal.timeout(Math.max(1, timeoutMs))
	const discoverySignal = AbortSignal.any([signal, timeoutSignal])
	const discoveredContexts = await fetchRouterModelContexts(baseUrl, apiKey, discoverySignal)
	const cacheKey = `${baseUrl ?? process.env.LLM_BASE_URL ?? "http://localhost:8080/v1"}\n${model}`
	if (discoveredContexts !== null) {
		const discovered = discoveredContexts.contexts[model]
		if (discovered) {
			modelContextWindowCache.set(cacheKey, {
				value: discovered,
				expiresAt: Date.now() + MODEL_CONTEXT_WINDOW_CACHE_TTL_MS,
			})
			return discovered
		}
		if (discoveredContexts.complete) {
			// A complete authoritative response that no longer contains this model
			// invalidates any prior value immediately.
			modelContextWindowCache.delete(cacheKey)
			return undefined
		}
	}
	if (!discoverySignal.aborted && discoveredContexts === null) {
		const compatible = await fetchCompatibleModelContext(baseUrl, apiKey, model, discoverySignal)
		if (compatible) {
			modelContextWindowCache.set(cacheKey, {
				value: compatible,
				expiresAt: Date.now() + MODEL_CONTEXT_WINDOW_CACHE_TTL_MS,
			})
			return compatible
		}
	}
	const cached = modelContextWindowCache.get(cacheKey)
	if (!cached) return undefined
	if (cached.expiresAt <= Date.now()) {
		modelContextWindowCache.delete(cacheKey)
		return undefined
	}
	return cached.value
}

async function fetchCompatibleModelContext(
	baseUrl: string | undefined,
	apiKey: string | undefined,
	model: string,
	signal: AbortSignal,
): Promise<number | undefined> {
	try {
		const raw = baseUrl ?? process.env.LLM_BASE_URL ?? "http://localhost:8080/v1"
		const url = new URL(raw)
		url.pathname = `${url.pathname.replace(/\/+$/, "")}/models/${encodeURIComponent(model)}`
		const headers: Record<string, string> = {}
		const effectiveApiKey = apiKey ?? process.env.LLM_API_KEY ?? "local"
		if (effectiveApiKey) headers.Authorization = `Bearer ${effectiveApiKey}`
		const response = await fetch(url.toString(), { headers, signal })
		if (!response.ok) return undefined
		const payload: unknown = await response.json()
		if (typeof payload !== "object" || payload === null) return undefined
		for (const key of ["context_length", "max_model_len", "max_context_length", "context_window"] as const) {
			const value = (payload as Record<string, unknown>)[key]
			if (typeof value === "number" && Number.isFinite(value) && value > 0) return Math.floor(value)
		}
		return undefined
	} catch {
		return undefined
	}
}

export async function fetchRouterModelContexts(
	baseUrl: string | undefined,
	apiKey: string | undefined,
	signal: AbortSignal,
): Promise<RouterModelContexts | null> {
	const url = routerApiUrl(baseUrl)
	if (!url) return null
	try {
		const headers: Record<string, string> = {}
		const effectiveApiKey = apiKey ?? process.env.LLM_API_KEY ?? "local"
		if (effectiveApiKey) headers.Authorization = `Bearer ${effectiveApiKey}`
		const response = await fetch(`${url}/api/models`, { headers, signal })
		if (!response.ok) return null
		const payload: unknown = await response.json()
		const rows = Array.isArray(payload)
			? payload
			: typeof payload === "object" && payload !== null && Array.isArray((payload as { models?: unknown }).models)
				? (payload as { models: unknown[] }).models
				: []
		const contexts: Record<string, number> = {}
		const capabilities: Record<string, ModelCapabilities> = {}
		for (const row of rows) {
			if (typeof row !== "object" || row === null) continue
			const id = (row as { id?: unknown }).id
			const context = (row as { context?: unknown }).context
			if (typeof id === "string" && typeof context === "number" && Number.isFinite(context) && context > 0) {
				contexts[id] = Math.floor(context)
			}
			if (typeof id === "string") {
				const profile = (row as { profile?: unknown }).profile
				capabilities[id] = {
					...modelCapabilitiesFor(id),
					...(profile === "vision" ? { multimodal: true } : {}),
					...(contexts[id] ? { contextWindow: contexts[id] } : {}),
				}
			}
		}
		try {
			const aliasesResponse = await fetch(`${url}/api/aliases`, { headers, signal })
			if (!aliasesResponse.ok) return { contexts, capabilities, complete: false }
			const aliasesPayload: unknown = await aliasesResponse.json()
			return {
				contexts: addAliasModelContexts(contexts, Array.isArray(aliasesPayload) ? aliasesPayload : []),
				capabilities: addAliasValues(capabilities, Array.isArray(aliasesPayload) ? aliasesPayload : []),
				complete: Array.isArray(aliasesPayload),
			}
		} catch {
			return { contexts, capabilities, complete: false }
		}
	} catch {
		return null
	}
}

export function addAliasModelContexts(modelContexts: Record<string, number>, rows: unknown[]): Record<string, number> {
	return addAliasValues(modelContexts, rows)
}

function addAliasValues<T>(values: Record<string, T>, rows: unknown[]): Record<string, T> {
	const result = { ...values }
	const targets = new Map<string, string>()
	for (const row of rows) {
		if (typeof row !== "object" || row === null) continue
		const alias = (row as { alias?: unknown }).alias
		const target = (row as { target?: unknown }).target
		if (typeof alias === "string" && typeof target === "string" && alias && target) targets.set(alias, target)
	}
	for (const alias of targets.keys()) {
		let target: string | undefined = alias
		const seen = new Set<string>()
		while (target && targets.has(target) && !seen.has(target)) {
			seen.add(target)
			target = targets.get(target)
		}
		if (target && !seen.has(target) && values[target] !== undefined) result[alias] = values[target]
	}
	return result
}

function routerApiUrl(baseUrl: string | undefined): string | null {
	const raw = baseUrl ?? process.env.LLM_BASE_URL ?? "http://localhost:8080/v1"
	try {
		const url = new URL(raw)
		url.pathname = url.pathname.replace(/\/+$/, "").replace(/\/v1$/i, "") || "/"
		url.search = ""
		url.hash = ""
		return url.toString().replace(/\/+$/, "")
	} catch {
		return null
	}
}
