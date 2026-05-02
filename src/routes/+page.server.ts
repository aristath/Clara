import { loadSettings } from "$lib/server/settings"
import { checkLLMHealth } from "$lib/server/llm"
import { listWorkflows } from "$lib/server/workflows"
import { listAgents } from "$lib/server/agents"
import { ensureWorkflowSchedulerStarted } from "$lib/server/scheduler"
import { loadProfiles } from "$lib/server/user-context"

export async function load(event?: { locals?: { userId?: string } }) {
	await ensureWorkflowSchedulerStarted()
	const settings = await loadSettings()
	const [health, workflows, agents, users] = await Promise.all([
		checkLLMHealth(settings.llmBaseUrl, settings.llmApiKey),
		listWorkflows(),
		listAgents(),
		loadProfiles(),
	])
	return {
		settings,
		models: health.models ?? [],
		workflows,
		agents,
		users,
		activeUserId: event?.locals?.userId ?? "user-1",
	}
}
