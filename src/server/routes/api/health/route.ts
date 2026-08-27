import { json } from "$lib/server/http-kit"
import { checkLLMHealth } from "$lib/server/integrations/llm"
import { loadSettings } from "$lib/server/core/settings"
import { audioTranscriptionStatus } from "$lib/server/audio/transcription"

export async function GET() {
	const settings = await loadSettings()
	const [llm, audioTranscription] = await Promise.all([
		checkLLMHealth(settings.llmBaseUrl, settings.llmApiKey),
		audioTranscriptionStatus(),
	])
	return json({ llm, audioTranscription })
}
