import { execFile } from "node:child_process"
import { promisify } from "node:util"
import { json } from "$lib/server/http-kit"
import { checkLLMHealth } from "$lib/server/integrations/llm"
import { loadSettings } from "$lib/server/core/settings"
import { expandSettings } from "$lib/server/core/workspace"
import { listTaskEntries } from "$lib/server/tasks/definitions"
import { getOrCreatePool } from "$lib/server/integrations/mcp-pool"
import { errorMessage, modelCapabilitiesFor, recommendedModels } from "@clara/shared"
import { readChatEmbeddingStats } from "$lib/server/chat/search"
import { appRoot } from "$lib/server/core/app-root"
import { readSchedulerRuntimeState } from "$lib/server/scheduling/scheduler"
import type { InvalidTaskDefinition, TaskDefinitionEntry } from "$lib/types/task"

const execFileAsync = promisify(execFile)

function isInvalidTaskEntry(task: TaskDefinitionEntry): task is InvalidTaskDefinition {
	return task.invalid === true
}

export async function GET() {
	const settings = expandSettings(await loadSettings())
	const [health, tasks, disk, mcpResult] = await Promise.allSettled([
		checkLLMHealth(settings.llmBaseUrl, settings.llmApiKey),
		Promise.resolve(listTaskEntries()),
		readDisk(),
		getOrCreatePool(settings.mcpServers ?? []),
	])
	const llm =
		health.status === "fulfilled" ? health.value : { ok: false, models: [], error: errorMessage(health.reason) }
	const model = settings.defaultModel
	const taskList = tasks.status === "fulfilled" ? tasks.value : []
	const invalidTasks = taskList.filter(isInvalidTaskEntry)
	const validTasks = taskList.filter((task) => !isInvalidTaskEntry(task))
	const chatMemoryTask = validTasks.find((task) => task.id === "chat-memory-review")
	return json({
		now: Date.now(),
		uptimeSeconds: Math.round(process.uptime()),
		settings: {
			llmBaseUrl: settings.llmBaseUrl,
			defaultModel: model,
			contextSize: settings.contextSize,
			workspace: settings.workspace,
			postRunHook: settings.postRunHook ?? null,
			memoryContext: settings.memoryContext ?? null,
		},
		llm,
		defaultModelCapabilities: modelCapabilitiesFor(model),
		recommendedModels: recommendedModels(llm.models),
		tasks:
			tasks.status === "fulfilled"
				? {
						ok: invalidTasks.length === 0,
						count: validTasks.length,
						invalid: invalidTasks.length,
						errors: invalidTasks.map((task) => ({ id: task.id, error: task.error })),
					}
				: { ok: false, error: errorMessage(tasks.reason) },
		scheduler: schedulerHealth(),
		memory: {
			context: settings.memoryContext ?? {
				enabled: true,
				limit: 5,
				minScore: 0.35,
				maxChars: 1600,
				timeoutMs: 1800,
			},
			chatEmbeddings: readChatEmbeddingStats(),
			reviewTask: chatMemoryTask
				? { id: chatMemoryTask.id, enabled: chatMemoryTask.enabled, schedule: chatMemoryTask.schedule }
				: null,
		},
		mcp:
			mcpResult.status === "fulfilled"
				? {
						ok: true,
						configured: settings.mcpServers.length,
						connected: mcpResult.value.map((handle) => ({ name: handle.name, tools: handle.tools.length })),
					}
				: {
						ok: false,
						configured: settings.mcpServers.length,
						error: errorMessage(mcpResult.reason),
					},
		disk: disk.status === "fulfilled" ? disk.value : { ok: false, error: errorMessage(disk.reason) },
	})
}

function schedulerHealth(): {
	ok: boolean
	started: boolean
	starting: boolean
	lastStartError: string | null
	runningCount: number
} {
	const state = readSchedulerRuntimeState()
	return {
		ok: state.started && !state.lastStartError,
		started: state.started,
		starting: state.starting,
		lastStartError: state.lastStartError,
		runningCount: state.runningTaskIds.length,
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
