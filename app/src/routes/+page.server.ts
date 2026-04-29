import { loadSettings } from "$lib/server/settings"
import { checkLLMHealth } from "$lib/server/llm"
import { listWorkflows } from "$lib/server/workflows"

export async function load() {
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
