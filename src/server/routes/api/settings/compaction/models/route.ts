import { error, json } from "$lib/server/http-kit"
import { subconciousConnection } from "$lib/server/integrations/subconcious"
import { fetchRouterJSON } from "$lib/server/integrations/llm"
import { firstNonEmpty } from "@clara/shared"

/** Router inventory includes registered models even when they are not currently loaded. */
export async function GET() {
	const { baseUrl, apiKey } = await subconciousConnection()
	const [inventory, aliases] = await Promise.all([
		fetchRouterJSON(baseUrl, apiKey, "/api/models", undefined, 10000),
		fetchRouterJSON(baseUrl, apiKey, "/api/aliases", undefined, 10000),
	])
	if (!inventory.ok || !aliases.ok) error(502, "Could not load models from the inference router")
	const models = inventory.body as { id: string; name?: string }[]
	const names = aliases.body as { alias: string; target: string }[]
	if (!Array.isArray(models) || !Array.isArray(names)) error(502, "Invalid inference router model inventory")
	return json({
		models: [
			...names.filter((a) => a.target).map((a) => ({ id: a.alias, name: `${a.alias} → ${a.target}` })),
			...models.map((m) => ({ id: m.id, name: firstNonEmpty(m.name) ?? m.id })),
		],
	})
}
