import { loadSettings } from "$lib/server/settings"
import { checkLLMHealth } from "$lib/server/llm"
import { listWorkflows } from "$lib/server/workflows"
import { ensureWorkflowSchedulerStarted } from "$lib/server/scheduler"

export async function load() {
	await ensureWorkflowSchedulerStarted()
	const [settings, health, workflows] = await Promise.all([
		loadSettings(),
		checkLLMHealth(),
		listWorkflows(),
	])
	return {
		settings,
		models: health.models ?? [],
		workflows,
	}
}
