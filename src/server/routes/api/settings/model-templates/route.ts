import { error, json, type RequestEvent } from "$lib/server/http-kit"
import { readJsonObjectBody } from "$lib/server/http"
import { isRecord } from "$lib/server/records"
import { loadSettings } from "$lib/server/core/settings"
import { readModelTemplate, saveModelTemplate } from "$lib/server/chat/model-templates"

interface RouterModel {
	id: string
	name?: string
	weights_format?: string
}
async function router(path: string, body?: object): Promise<unknown> {
	const settings = await loadSettings()
	const base = settings.llmBaseUrl.replace(/\/+$/, "").replace(/\/v1$/, "")
	const response = await fetch(base + path, {
		method: body ? "POST" : "GET",
		headers: { "content-type": "application/json", authorization: `Bearer ${settings.llmApiKey}` },
		...(body ? { body: JSON.stringify(body) } : {}),
		signal: AbortSignal.timeout(120_000),
	})
	const result = (await response.json()) as unknown
	if (!response.ok) {
		const detail =
			isRecord(result) && isRecord(result.error) ? result.error.message : isRecord(result) ? result.error : null
		error(400, typeof detail === "string" ? detail : `Template backend returned HTTP ${response.status}`)
	}
	return result
}
async function models() {
	const rows = (await router("/api/models")) as RouterModel[]
	if (!Array.isArray(rows)) error(502, "Invalid model inventory")
	return rows.map((m) => ({ id: m.id, name: m.name ?? m.id, supported: m.weights_format === "safetensors" }))
}
const sample = {
	messages: [
		{ role: "system", content: "You are a helpful assistant." },
		{ role: "user", content: "Hello" },
	],
	add_generation_prompt: true,
	chat_template_kwargs: { enable_thinking: true, preserve_thinking: true },
}
async function preview(model: string, template: string, request: object) {
	const result = (await router("/tokenize", {
		...request,
		chat_template_overrides: undefined,
		model,
		chat_template: template,
	})) as { tokens: number[]; count: number }
	if (!Array.isArray(result.tokens)) error(502, "Backend did not return prompt tokens")
	const decoded = (await router("/detokenize", { model, tokens: result.tokens })) as { prompt: string }
	return { prompt: decoded.prompt, count: result.count ?? result.tokens.length }
}
export async function GET({ url }: RequestEvent) {
	const inventory = await models()
	const model = url.searchParams.get("model")
	if (!model) return json({ models: inventory, document: null })
	const entry = inventory.find((m) => m.id === model)
	if (!entry) error(404, "Unknown model")
	const original = (await router(`/api/models/${encodeURIComponent(model)}/chat-template`)) as {
		template: string | null
	}
	return json({
		models: inventory,
		document: { ...readModelTemplate(model), original: original.template, supported: entry.supported },
	})
}
export async function POST({ request }: RequestEvent) {
	const body = await readJsonObjectBody(request)
	if (typeof body.model !== "string" || typeof body.template !== "string" || !body.template.trim())
		error(400, "Model and template are required")
	const entry = (await models()).find((m) => m.id === body.model)
	if (!entry) error(404, "Unknown model")
	if (!entry.supported) error(400, "This backend does not support per-request vLLM templates")
	if (body.action === "preview") {
		if (!isRecord(body.request) || !Array.isArray(body.request.messages))
			error(400, "Preview request must contain messages")
		return json(await preview(body.model, body.template, body.request))
	}
	if (typeof body.enabled !== "boolean" || typeof body.revision !== "string")
		error(400, "Enabled and revision are required")
	const current = readModelTemplate(body.model)
	if (body.enabled || current.template !== body.template) await preview(body.model, body.template, sample)
	try {
		const saved = saveModelTemplate(body.model, body.template, body.enabled, body.revision)
		return json({ ...saved, original: null, supported: true })
	} catch (err) {
		error(409, err instanceof Error ? err.message : "Could not save template")
	}
}
