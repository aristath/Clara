import { execFile } from "node:child_process"
import { promisify } from "node:util"
import { json } from "$lib/server/http-kit"
import { checkLLMHealth } from "$lib/server/integrations/llm"
import { loadSettings } from "$lib/server/core/settings"
import { expandSettings } from "$lib/server/core/workspace"
import { acquireMcpPool } from "$lib/server/integrations/mcp-pool"
import { errorMessage, modelCapabilitiesFor, recommendedModels } from "@clara/shared"
import { readChatEmbeddingStats } from "$lib/server/chat/search"
import { appRoot } from "$lib/server/core/app-root"
import packageMetadata from "../../../../../package.json"
import { audioTranscriptionStatus } from "$lib/server/audio/transcription"
import type { Settings } from "$lib/types/settings"
import { listPlaybookEntries } from "$lib/server/playbooks/definitions"
import type { InvalidPlaybookDefinition, PlaybookDefinitionEntry } from "$lib/types/playbook"

const execFileAsync = promisify(execFile)

function isInvalidPlaybookEntry(playbook: PlaybookDefinitionEntry): playbook is InvalidPlaybookDefinition {
	return playbook.invalid === true
}

export async function GET() {
	const settings = expandSettings(await loadSettings())
	const [health, playbooks, disk, mcpResult, audioTranscription] = await Promise.allSettled([
		checkLLMHealth(settings.llmBaseUrl, settings.llmApiKey),
		Promise.resolve(listPlaybookEntries()),
		readDisk(),
		readMcpDiagnostics(settings.mcpServers ?? []),
		audioTranscriptionStatus(),
	])
	const llm =
		health.status === "fulfilled" ? health.value : { ok: false, models: [], error: errorMessage(health.reason) }
	const model = settings.defaultModel
	const playbookList = playbooks.status === "fulfilled" ? playbooks.value : []
	const invalidPlaybooks = playbookList.filter(isInvalidPlaybookEntry)
	const validPlaybooks = playbookList.filter((playbook) => !isInvalidPlaybookEntry(playbook))
	const chatMemoryPlaybook = validPlaybooks.find((playbook) => playbook.id === "chat-memory-review")
	return json({
		now: Date.now(),
		core: { version: packageMetadata.version },
		uptimeSeconds: Math.round(process.uptime()),
		settings: {
			llmBaseUrl: settings.llmBaseUrl,
			defaultModel: model,
			contextSize: settings.contextSize,
			contextCompaction: settings.contextCompaction ?? null,
			workspace: settings.workspace,
			postRunHook: settings.postRunHook ?? null,
			memoryContext: settings.memoryContext ?? null,
		},
		llm,
		audioTranscription:
			audioTranscription.status === "fulfilled"
				? audioTranscription.value
				: { ok: false, reason: errorMessage(audioTranscription.reason) },
		defaultModelCapabilities:
			(health.status === "fulfilled" ? health.value.modelCapabilities?.[model] : undefined) ??
			modelCapabilitiesFor(model),
		recommendedModels: recommendedModels(llm.models),
		playbooks:
			playbooks.status === "fulfilled"
				? {
						ok: invalidPlaybooks.length === 0,
						count: validPlaybooks.length,
						invalid: invalidPlaybooks.length,
						errors: invalidPlaybooks.map((playbook) => ({ id: playbook.id, error: playbook.error })),
					}
				: { ok: false, error: errorMessage(playbooks.reason) },
		memory: {
			context: settings.memoryContext ?? {
				enabled: true,
				limit: 5,
				minScore: 0.35,
				maxChars: 1600,
				timeoutMs: 1800,
			},
			chatEmbeddings: readChatEmbeddingStats({ settings }),
			reviewPlaybook: chatMemoryPlaybook
				? {
						id: chatMemoryPlaybook.id,
						enabled: chatMemoryPlaybook.enabled,
						schedule: chatMemoryPlaybook.schedule,
					}
				: null,
		},
		mcp:
			mcpResult.status === "fulfilled"
				? {
						ok: mcpResult.value.servers.every((server) => server.status === "available"),
						configured: settings.mcpServers.length,
						connected: mcpResult.value.connected,
						servers: mcpResult.value.servers,
					}
				: {
						ok: false,
						configured: settings.mcpServers.length,
						error: errorMessage(mcpResult.reason),
					},
		disk: disk.status === "fulfilled" ? disk.value : { ok: false, error: errorMessage(disk.reason) },
	})
}

async function readMcpDiagnostics(configs: Settings["mcpServers"]): Promise<{
	connected: { name: string; tools: number }[]
	servers: ReturnType<Awaited<ReturnType<typeof acquireMcpPool>>["states"]>
}> {
	const lease = await acquireMcpPool(configs)
	try {
		return {
			connected: lease.handles().map((handle) => ({ name: handle.name, tools: handle.tools.length })),
			servers: lease.states(),
		}
	} finally {
		await lease.release()
	}
}

async function readDisk(): Promise<{
	ok: true
	filesystem: string
	used: string
	available: string
	capacity: string
	mount: string
}> {
	const { stdout } = await execFileAsync("df", ["-h", appRoot()])
	const [, line] = stdout.trim().split("\n")
	const [filesystem, , used, available, capacity, mount] = line.trim().split(/\s+/)
	return { ok: true, filesystem, used, available, capacity, mount }
}
