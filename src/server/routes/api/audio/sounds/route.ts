import { loadSoundCatalog, saveSoundCatalog } from "$lib/server/integrations/sound-library"
import { json, type RequestEvent } from "$lib/server/http-kit"
import { readJsonBody } from "$lib/server/http"
import { refreshDefaultSoundBreathing } from "$lib/server/integrations/breathing"

export async function GET() {
	return json(await loadSoundCatalog())
}
export async function PUT({ request }: RequestEvent) {
	const catalog = await saveSoundCatalog(await readJsonBody(request))
	void refreshDefaultSoundBreathing().catch((err: unknown) =>
		console.error("Failed to refresh sound breathing:", err),
	)
	return json(catalog)
}
