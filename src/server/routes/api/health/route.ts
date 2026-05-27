import { json } from "$lib/server/http-kit"
import { checkLLMHealth } from "$lib/server/integrations/llm"
import { loadSettings } from "$lib/server/core/settings"

export async function GET() {
	const settings = await loadSettings()
	const llm = await checkLLMHealth(settings.llmBaseUrl, settings.llmApiKey)
	return json({ llm })
}
