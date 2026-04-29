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
	apiKey?: string
): Promise<{ ok: boolean; models?: string[]; error?: string }> {
	const client = createLLMClient(baseUrl, apiKey)
	try {
		const list = await client.models.list()
		return { ok: true, models: list.data.map((m) => m.id) }
	} catch (err: any) {
		return { ok: false, error: err.message }
	}
}
