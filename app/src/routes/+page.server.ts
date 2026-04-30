import { loadSettings } from "$lib/server/settings"
import { checkLLMHealth } from "$lib/server/llm"
import { listWorkflows } from "$lib/server/workflows"
import { listAgents } from "$lib/server/agents"
import { ensureWorkflowSchedulerStarted } from "$lib/server/scheduler"

export async function load() {
	await ensureWorkflowSchedulerStarted()
	const settings = await loadSettings()
	const [health, workflows, agents] = await Promise.all([
		checkLLMHealth(settings.llmBaseUrl, settings.llmApiKey),
		listWorkflows(),
		listAgents(),
	])
	return {
		settings,
		models: health.models ?? [],
		workflows,
		agents,
	}
}
