import { loadSettings } from "$lib/server/core/settings"
import { checkLLMHealth } from "$lib/server/integrations/llm"
import { listAgents } from "$lib/server/instructions/agents"
import { ensureSchedulerStarted } from "$lib/server/scheduling/scheduler"
import { loadProfiles } from "$lib/server/core/users"

export async function load(event?: { locals?: { userId?: string } }) {
	await ensureSchedulerStarted()
	const settings = await loadSettings()
	const [health, agents, users] = await Promise.all([
		checkLLMHealth(settings.llmBaseUrl, settings.llmApiKey),
		listAgents(),
		loadProfiles(),
	])
	return {
		settings,
		models: health.models ?? [],
		modelContexts: health.modelContexts ?? {},
		agents,
		users,
		activeUserId: event?.locals?.userId ?? "user-1",
	}
}
