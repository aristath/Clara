import { execFile } from "node:child_process"
import { promisify } from "node:util"
import { json } from "@sveltejs/kit"
import { checkLLMHealth } from "$lib/server/llm"
import { loadSettings } from "$lib/server/settings"
import { listWorkflows } from "$lib/server/workflows"
import { getOrCreatePool } from "$lib/server/mcp-pool"
import { modelCapabilitiesFor, recommendedModels } from "$lib/model-capabilities"

const execFileAsync = promisify(execFile)

export async function GET() {
	const settings = await loadSettings()
	const [health, workflows, disk, mcpResult] = await Promise.allSettled([
		checkLLMHealth(settings.llmBaseUrl, settings.llmApiKey),
		listWorkflows(),
		readDisk(),
		getOrCreatePool(settings.mcpServers ?? []),
	])
	const llm = health.status === "fulfilled" ? health.value : { ok: false, models: [], error: health.reason?.message ?? String(health.reason) }
	const model = settings.defaultModel
	return json({
		now: Date.now(),
		uptimeSeconds: Math.round(process.uptime()),
		settings: {
			llmBaseUrl: settings.llmBaseUrl,
			defaultModel: model,
			contextSize: settings.contextSize,
			workspace: settings.workspace,
			postRunHook: settings.postRunHook ?? null,
		},
		llm,
		defaultModelCapabilities: modelCapabilitiesFor(model),
		recommendedModels: recommendedModels(llm.models),
		workflows: workflows.status === "fulfilled" ? { ok: true, count: workflows.value.length } : { ok: false, error: workflows.reason?.message ?? String(workflows.reason) },
		mcp: mcpResult.status === "fulfilled"
			? { ok: true, configured: settings.mcpServers.length, connected: mcpResult.value.map((handle) => ({ name: handle.name, tools: handle.tools.length })) }
			: { ok: false, configured: settings.mcpServers.length, error: mcpResult.reason?.message ?? String(mcpResult.reason) },
		disk: disk.status === "fulfilled" ? disk.value : { ok: false, error: disk.reason?.message ?? String(disk.reason) },
	})
}

async function readDisk(): Promise<{ ok: true; filesystem: string; used: string; available: string; capacity: string; mount: string }> {
	const { stdout } = await execFileAsync("df", ["-h", process.cwd()])
	const [, line] = stdout.trim().split("\n")
	const [filesystem, , used, available, capacity, mount] = line.trim().split(/\s+/)
	return { ok: true, filesystem, used, available, capacity, mount }
}
