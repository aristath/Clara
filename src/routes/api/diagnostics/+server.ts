import { execFile } from "node:child_process"
import { promisify } from "node:util"
import { json } from "@sveltejs/kit"
import { checkLLMHealth } from "$lib/server/llm"
import { loadSettings } from "$lib/server/settings"
import { expandSettings } from "$lib/server/workspace"
import { listPipelines } from "$lib/server/task-pipelines"
import { getOrCreatePool } from "$lib/server/mcp-pool"
import { modelCapabilitiesFor, recommendedModels } from "$lib/model-capabilities"
import { getSessionsHandle } from "$lib/server/db"

const execFileAsync = promisify(execFile)

export async function GET() {
	const settings = expandSettings(await loadSettings())
	const [health, pipelines, disk, mcpResult] = await Promise.allSettled([
		checkLLMHealth(settings.llmBaseUrl, settings.llmApiKey),
		Promise.resolve(listPipelines()),
		readDisk(),
		getOrCreatePool(settings.mcpServers ?? []),
	])
	const llm = health.status === "fulfilled" ? health.value : { ok: false, models: [], error: health.reason?.message ?? String(health.reason) }
	const model = settings.defaultModel
	const pipelineList = pipelines.status === "fulfilled" ? pipelines.value : []
	const chatMemoryPipeline = pipelineList.find((pipeline) => pipeline.id === "chat-memory-review")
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
		pipelines: pipelines.status === "fulfilled" ? { ok: true, count: pipelineList.length } : { ok: false, error: pipelines.reason?.message ?? String(pipelines.reason) },
		memory: {
			context: settings.memoryContext ?? { enabled: true, limit: 5, minScore: 0.35, maxChars: 1600, timeoutMs: 1800 },
			chatEmbeddings: readChatEmbeddingStats(),
			reviewPipeline: chatMemoryPipeline
				? { id: chatMemoryPipeline.id, enabled: chatMemoryPipeline.enabled, schedule: chatMemoryPipeline.schedule }
				: null,
		},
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

function readChatEmbeddingStats(): { messages: number; embeddings: number; reviewCursors: number; pendingReviewMessages: number; coverage: number } {
	try {
		const handle = getSessionsHandle()
		const row = handle.db.prepare(`
			select
				(select count(*) from messages where content <> '') as messages,
				(select count(*) from message_embeddings) as embeddings,
				(select count(*) from chat_memory_reviews) as reviewCursors,
				(
					select count(*)
					from messages m
					left join chat_memory_reviews r on r.session_id = m.session_id
					where m.content <> ''
					  and m.created_at < ?
					  and m.id > coalesce(r.reviewed_through_id, 0)
				) as pendingReviewMessages
		`).get(Date.now() - 45 * 60_000) as { messages: number; embeddings: number; reviewCursors: number; pendingReviewMessages: number }
		const messages = Number(row.messages ?? 0)
		const embeddings = Number(row.embeddings ?? 0)
		return {
			messages,
			embeddings,
			reviewCursors: Number(row.reviewCursors ?? 0),
			pendingReviewMessages: Number(row.pendingReviewMessages ?? 0),
			coverage: messages > 0 ? Math.round((embeddings / messages) * 100) : 100,
		}
	} catch {
		return { messages: 0, embeddings: 0, reviewCursors: 0, pendingReviewMessages: 0, coverage: 0 }
	}
}
