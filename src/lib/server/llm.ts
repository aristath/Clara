import OpenAI from "openai"
import { env } from "$env/dynamic/private"

export function createLLMClient(baseUrl?: string, apiKey?: string) {
	return new OpenAI({
		baseURL: baseUrl ?? env.LLM_BASE_URL ?? "http://localhost:8080/v1",
		apiKey: apiKey ?? env.LLM_API_KEY ?? "local",
	})
}

export async function checkLLMHealth(
	baseUrl?: string,
	apiKey?: string,
	timeoutMs = 2000,
): Promise<{ ok: boolean; models?: string[]; error?: string }> {
	const client = createLLMClient(baseUrl, apiKey)
	const controller = new AbortController()
	const timer = setTimeout(() => controller.abort(), timeoutMs)
	try {
		const list = await client.models.list({ signal: controller.signal })
		return { ok: true, models: list.data.map((m) => m.id) }
	} catch (err: any) {
		// Slow / down LLM shouldn't block page load — return empty so the
		// settings UI still renders. The user can re-open settings to retry.
		return { ok: false, error: err.message }
	} finally {
		clearTimeout(timer)
	}
}
