import { getSessionsHandle } from "../../core/user-db"
import { currentUserId } from "../../core/users"
import { queueChatMessage, startChatMessageQueue } from "../../chat/message-queue"
import { getChatRun, abortChatRun, hasRunningChatRun } from "../../chat/run-state"
import { normalizeContent, stripToolTraceBlocks, textContent } from "@clara/shared"
import { WorkflowCoordinator } from "./coordinator"
import { renderPrompt, type WorkflowBody } from "./spec"
import { type Iteration, WorkflowStore } from "./store"
import { type ToolJob, type ToolJobStore, terminalJobStatuses } from "../jobs/store"
import { type ToolResult } from "../types"
import { parseWorkerSessionMetadata, type WorkerSessionMetadata } from "../../chat/internal-sessions"
import { workflowOutputs } from "./results"

async function startAgent(
	job: ToolJob,
	index: number,
	body: Extract<WorkflowBody, { prompt: string }>,
	context: Record<string, unknown>,
	signal: AbortSignal,
) {
	await Promise.resolve()
	signal.throwIfAborted()
	const handle = getSessionsHandle()
	const sessionId = "system_worker_" + job.id + (job.name === "repeat" ? "" : "_" + index)
	const queue = handle.db.transaction(() => {
		const existing = handle.stmts.getSession.get(sessionId) as { meta?: string } | undefined
		if (existing) {
			const meta = parseWorkerSessionMetadata(existing.meta)
			if (meta?.system.jobId !== job.id || meta.system.ownerUserId !== currentUserId())
				throw new Error("Worker session ownership mismatch")
			meta.system.iteration = index
			if (body.reasoning_effort !== undefined) meta.reasoning_effort = body.reasoning_effort
			handle.stmts.updateSessionMeta.run(JSON.stringify(meta), Date.now(), sessionId)
		} else {
			const now = Date.now()
			const meta: WorkerSessionMetadata = {
				system: {
					kind: "worker",
					jobId: job.id,
					iteration: index,
					ownerUserId: job.owner.userId,
					parentSessionId: job.owner.sessionId,
					agent: body.agent,
					systemPrompt: body.system_prompt,
					profile: job.owner.profile,
					workspace: job.owner.workspace,
				},
				...(body.reasoning_effort === undefined ? {} : { reasoning_effort: body.reasoning_effort }),
				listening_mode: "disabled",
			}
			handle.stmts.insertSession.run(sessionId, "Worker: " + job.name, now, now, body.agent ?? null)
			handle.stmts.updateSessionMeta.run(JSON.stringify(meta), now, sessionId)
		}
		const prompt =
			job.name === "spawn_agent"
				? body.prompt
				: renderPrompt(body.prompt, context) + "\n\nIteration input (JSON data):\n" + JSON.stringify(context)
		return queueChatMessage({
			requestId: "workflow:" + job.id + ":" + index,
			sessionId,
			content: textContent(prompt),
			agentId: body.agent,
		})
	})()
	startChatMessageQueue()
	return { sessionId, queueId: queue.id }
}
async function agentResult(job: ToolJob, iteration: Iteration, store: ToolJobStore) {
	await Promise.resolve()
	if (!iteration.queueId || !iteration.sessionId)
		return {
			status: "unknown" as const,
			result: { ok: false, text: "Worker checkpoint is missing.", data: { outcomeUnknown: true } },
		}
	const db = getSessionsHandle().db
	const queue = db
		.prepare("SELECT status, error, message_id, run_id FROM chat_message_queue WHERE id=?")
		.get(iteration.queueId) as
		| { status: string; error: string | null; message_id: number | null; run_id: string | null }
		| undefined
	if (!queue)
		return {
			status: "unknown" as const,
			result: { ok: false, text: "Worker queue entry is missing.", data: { outcomeUnknown: true } },
		}
	if (queue.status === "queued" || queue.status === "running" || hasRunningChatRun(iteration.sessionId)) return null
	const jobs = store.children(job.id, iteration.sessionId, iteration.index)
	if (jobs.some((child) => !terminalJobStatuses.includes(child.status))) return null
	if (
		!job.cancelRequested &&
		db
			.prepare("SELECT 1 FROM tool_job_failures WHERE session_id=? AND status!='done' LIMIT 1")
			.get(iteration.sessionId)
	)
		return null
	const run = queue.run_id
		? (db.prepare("SELECT status FROM chat_run_records WHERE id=?").get(queue.run_id) as
				| { status: string }
				| undefined)
		: undefined
	if (queue.error === "cancelled" || run?.status === "cancelled")
		return {
			status: "cancelled" as const,
			result: { ok: false, text: "Agent cancelled.", data: { cancelled: true, session_id: iteration.sessionId } },
		}
	if (queue.status === "failed")
		return {
			status: "failed" as const,
			result: { ok: false, text: queue.error ?? "Agent failed.", data: { session_id: iteration.sessionId } },
		}
	const last = db
		.prepare(
			"SELECT content FROM messages WHERE session_id=? AND role='assistant' AND id>? ORDER BY id DESC LIMIT 1",
		)
		.get(iteration.sessionId, queue.message_id ?? 0) as { content: string } | undefined
	const texts = normalizeContent(last?.content)
		.parts.filter((part) => part.type === "text")
		.map((part) => part.text)
	const clean = (value: string) =>
		stripToolTraceBlocks(value.replace(/<think>[\s\S]*?<\/think>/g, "").replace(/<think>[\s\S]*$/g, "")).trim()
	const text = clean(texts.join(""))
	const finalText = clean(texts.at(-1) ?? "")
	const data: Record<string, unknown> = {
		session_id: iteration.sessionId,
		child_job_ids: jobs.map((child) => child.id),
	}
	try {
		data.json = JSON.parse(finalText.replace(/^\s*```(?:json)?\s*\n([\s\S]*?)\n```\s*$/, "$1"))
	} catch {
		/* plain text result */
	}
	return {
		status: "succeeded" as const,
		result: { ok: true, text, data, ...workflowOutputs(jobs.map((child) => child.result)) },
	}
}
export function workflowCoordinator(store: ToolJobStore): WorkflowCoordinator {
	return new WorkflowCoordinator(store, {
		startAgent,
		agentResult: (job, iteration) => agentResult(job, iteration, store),
		acknowledgeAgent: (iteration) => {
			if (iteration.queueId)
				store.db
					.prepare("UPDATE chat_message_queue SET status='done' WHERE id=? AND status='failed'")
					.run(iteration.queueId)
		},
	})
}
export async function cancelWorkflow(job: ToolJob): Promise<void> {
	const handle = getSessionsHandle()
	for (const row of new WorkflowStore(handle.db).list(job.id)) {
		if (!row.sessionId) continue
		const active = getChatRun(null, row.sessionId)
		if (active) abortChatRun(active)
		if (row.queueId)
			handle.db
				.prepare(
					"UPDATE chat_message_queue SET status='failed', error='cancelled' WHERE id=? AND status='queued'",
				)
				.run(row.queueId)
	}
	const { getToolJobExecutor } = await import("../jobs/service")
	const executor = getToolJobExecutor()
	await Promise.allSettled(
		executor.store
			.children(job.id)
			.filter((child) => !terminalJobStatuses.includes(child.status))
			.map((child) => executor.cancel(child.id)),
	)
}
export async function runAgentJob(prompt: string, options: import("../types").AgentRunOpts = {}): Promise<string> {
	const { dispatchToolJob } = await import("../jobs/service")
	const { randomUUID } = await import("node:crypto")
	const { defaultWorkspace } = await import("../../core/workspace")
	const result: ToolResult = await dispatchToolJob({
		name: "spawn_agent",
		args: {
			prompt,
			...(options.agent ? { agent: options.agent } : {}),
			...(options.reasoningEffort ? { reasoning_effort: options.reasoningEffort } : {}),
			...(options.systemPrompt ? { system_prompt: options.systemPrompt } : {}),
		},
		callId: randomUUID(),
		mode: "wait",
		owner: {
			userId: currentUserId(),
			runId: randomUUID(),
			parentJobId: options.parentJobId,
			parentIteration: options.parentIteration,
			sessionId: options.parentSessionId,
			profile: options.profile,
			workspace: options.workspace ?? defaultWorkspace(),
		},
		resources: [],
		dependencies: [],
		signal: options.signal,
	})
	if (!result.ok) throw new Error(result.text)
	return result.text
}
