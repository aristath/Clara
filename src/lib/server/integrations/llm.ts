import OpenAI from "openai"
import { errorMessage } from "@clara/shared"

export interface LLMHealth {
	ok: boolean
	models?: string[]
	modelContexts?: Record<string, number>
	error?: string
}

export function createLLMClient(baseUrl?: string, apiKey?: string) {
	return new OpenAI({
		baseURL: baseUrl ?? process.env.LLM_BASE_URL ?? "http://localhost:8080/v1",
		apiKey: apiKey ?? process.env.LLM_API_KEY ?? "local",
		timeout: llmTimeoutMs(),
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
		const modelContexts = await fetchRouterModelContexts(baseUrl, apiKey, controller.signal)
		return { ok: true, models: list.data.map((m) => m.id), modelContexts }
	} catch (err: unknown) {
		// Slow / down LLM shouldn't block page load — return empty so the
		// settings UI still renders. The user can re-open settings to retry.
		return { ok: false, error: errorMessage(err) }
	} finally {
		clearTimeout(timer)
	}
}

async function fetchRouterModelContexts(
	baseUrl: string | undefined,
	apiKey: string | undefined,
	signal: AbortSignal,
): Promise<Record<string, number>> {
	const url = routerApiUrl(baseUrl)
	if (!url) return {}
	try {
		const headers: Record<string, string> = {}
		const effectiveApiKey = apiKey ?? process.env.LLM_API_KEY ?? "local"
		if (effectiveApiKey) headers.Authorization = `Bearer ${effectiveApiKey}`
		const response = await fetch(`${url}/api/models`, { headers, signal })
		if (!response.ok) return {}
		const payload: unknown = await response.json()
		const rows = Array.isArray(payload)
			? payload
			: typeof payload === "object" && payload !== null && Array.isArray((payload as { models?: unknown }).models)
				? (payload as { models: unknown[] }).models
				: []
		const contexts: Record<string, number> = {}
		for (const row of rows) {
			if (typeof row !== "object" || row === null) continue
			const id = (row as { id?: unknown }).id
			const context = (row as { context?: unknown }).context
			if (typeof id === "string" && typeof context === "number" && Number.isFinite(context) && context > 0) {
				contexts[id] = Math.floor(context)
			}
		}
		return contexts
	} catch {
		return {}
	}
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
