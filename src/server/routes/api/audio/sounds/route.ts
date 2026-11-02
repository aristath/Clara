import { loadSoundCatalog, saveSoundCatalog, SoundCatalogPublishedError } from "$lib/server/integrations/sound-library"
import { error, json, type RequestEvent } from "$lib/server/http-kit"
import { readJsonBody } from "$lib/server/http"
import { refreshDefaultSoundBreathing } from "$lib/server/integrations/breathing"

export async function GET() {
	return json(await loadSoundCatalog())
}
export async function PUT({ request }: RequestEvent) {
	let catalog: unknown
	let saveError: SoundCatalogPublishedError | undefined
	try {
		catalog = await saveSoundCatalog(await readJsonBody(request))
	} catch (err) {
		if (!(err instanceof SoundCatalogPublishedError)) throw err
		catalog = err.catalog
		saveError = err
	}
	void refreshDefaultSoundBreathing().catch((err: unknown) =>
		console.error("Failed to refresh sound breathing:", err),
	)
	if (saveError) error(500, saveError.message)
	return json(catalog)
}
