import { loadSettings } from "$lib/server/settings"
import { checkLLMHealth } from "$lib/server/llm"
import { listWorkflows } from "$lib/server/workflows"
import { listAgents } from "$lib/server/agents"
import { listDatabases } from "$lib/server/databases"
import { ensureWorkflowSchedulerStarted } from "$lib/server/scheduler"

export async function load() {
	await ensureWorkflowSchedulerStarted()
	const [settings, health, workflows, agents, databases] = await Promise.all([
		loadSettings(),
		checkLLMHealth(),
		listWorkflows(),
		listAgents(),
		listDatabases(),
	])
	return {
		settings,
		models: health.models ?? [],
		workflows,
		agents,
		databases,
	}
}
