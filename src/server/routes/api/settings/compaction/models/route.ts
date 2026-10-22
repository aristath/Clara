import { error, json } from "$lib/server/http-kit"
import { subconciousConnection } from "$lib/server/integrations/subconcious"
import { firstNonEmpty } from "@clara/shared"

/** Router inventory includes registered models even when they are not currently loaded. */
export async function GET() {
	const { baseUrl, apiKey } = await subconciousConnection()
	const root = baseUrl.replace(/\/v1$/, "")
	const init = {
		headers: apiKey ? { authorization: `Bearer ${apiKey}` } : undefined,
		signal: AbortSignal.timeout(10_000),
	}
	const [inventory, aliases] = await Promise.all([
		fetch(`${root}/api/models`, init),
		fetch(`${root}/api/aliases`, init),
	])
	if (!inventory.ok || !aliases.ok) error(502, "Could not load models from the inference router")
	const models = (await inventory.json()) as { id: string; name?: string }[]
	const names = (await aliases.json()) as { alias: string; target: string }[]
	if (!Array.isArray(models) || !Array.isArray(names)) error(502, "Invalid inference router model inventory")
	return json({
		models: [
			...names.filter((a) => a.target).map((a) => ({ id: a.alias, name: `${a.alias} → ${a.target}` })),
			...models.map((m) => ({ id: m.id, name: firstNonEmpty(m.name) ?? m.id })),
		],
	})
}
