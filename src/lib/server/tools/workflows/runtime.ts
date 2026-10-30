import { getToolJobStore } from "../jobs/runtime-store"
import { chatStore } from "../../chat/file-store"
import { queueRecord, updateQueueRecord } from "../../chat/queue-store"
import { getChatRunRecord } from "../../observability/chat-run-history"
import { currentUserId } from "../../core/users"
import { queueChatMessage, startChatMessageQueue } from "../../chat/message-queue"
import { getChatRun, abortChatRun, hasRunningChatRun } from "../../chat/run-state"
import { normalizeContent, textContent } from "@clara/shared"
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
	const sessionId = "system_worker_" + job.id + (job.name === "repeat" ? "" : "_" + index)
	const queue = (() => {
		const existing = chatStore().session(sessionId)
		if (existing) {
			const meta = parseWorkerSessionMetadata(existing.meta)
			if (meta?.system.jobId !== job.id || meta.system.ownerUserId !== currentUserId())
				throw new Error("Worker session ownership mismatch")
			meta.system.iteration = index
			if (body.reasoning_effort !== undefined) meta.reasoning_effort = body.reasoning_effort
			chatStore().update(sessionId, (chat) => {
				chat.metadata.meta = meta as unknown as Record<string, unknown>
				chat.metadata.updated_at = Date.now()
			})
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
			chatStore().create({
				format: 2,
				id: sessionId,
				name: "Worker: " + job.name,
				name_source: "manual",
				created_at: now,
				updated_at: now,
				agent_id: body.agent ?? null,
				archived_at: null,
				meta: meta as unknown as Record<string, unknown>,
			})
		}
		const prompt =
			job.name === "spawn_clara_agent"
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
	const queue = queueRecord(iteration.queueId)
	if (!queue)
		return {
			status: "unknown" as const,
			result: { ok: false, text: "Worker queue entry is missing.", data: { outcomeUnknown: true } },
		}
	if (queue.status === "queued" || queue.status === "running" || hasRunningChatRun(iteration.sessionId)) return null
	const jobs = store.children(job.id, iteration.sessionId, iteration.index)
	if (jobs.some((child) => !terminalJobStatuses.includes(child.status))) return null
	if (!job.cancelRequested && store.hasUnfinishedEvents(iteration.sessionId)) return null
	const run = queue.run_id ? getChatRunRecord(queue.run_id, true) : null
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
	const last = chatStore()
		.messages(iteration.sessionId, { includeStreaming: true })
		.findLast((message) => message.role === "assistant" && message.id > (queue.message_id ?? 0))
	const texts = normalizeContent(last?.content)
		.parts.filter((part) => part.type === "text")
		.map((part) => part.text)
	const clean = (value: string) =>
		value
			.replace(/<think>[\s\S]*?<\/think>/g, "")
			.replace(/<think>[\s\S]*$/g, "")
			.trim()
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
			if (iteration.queueId && queueRecord(iteration.queueId)?.status === "failed")
				updateQueueRecord(iteration.queueId, { status: "done" })
		},
	})
}
export async function cancelWorkflow(job: ToolJob): Promise<void> {
	for (const row of new WorkflowStore(getToolJobStore()).list(job.id)) {
		if (!row.sessionId) continue
		const active = getChatRun(null, row.sessionId)
		if (active) abortChatRun(active)
		if (row.queueId && queueRecord(row.queueId)?.status === "queued")
			updateQueueRecord(row.queueId, { status: "failed", error: "cancelled" })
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
export const runAgentJob = (prompt: string, options: import("../types").AgentRunOpts = {}) =>
	runWorkerJob("spawn_agent", prompt, options)
export const runClaraAgentJob = (prompt: string, options: import("../types").AgentRunOpts = {}) =>
	runWorkerJob("spawn_clara_agent", prompt, options)
export const runMagiJob = (prompt: string, options: import("../types").AgentRunOpts = {}) =>
	runWorkerJob("consult_magi", prompt, options)

async function runWorkerJob(name: string, prompt: string, options: import("../types").AgentRunOpts): Promise<string> {
	const { dispatchToolJob } = await import("../jobs/service")
	const { randomUUID } = await import("node:crypto")
	const { defaultWorkspace } = await import("../../core/workspace")
	const result: ToolResult = await dispatchToolJob({
		name,
		args: {
			prompt,
			...(options.agent && name !== "consult_magi" ? { agent: options.agent } : {}),
			...(options.reasoningEffort ? { reasoning_effort: options.reasoningEffort } : {}),
			...(options.systemPrompt && name === "spawn_clara_agent" ? { system_prompt: options.systemPrompt } : {}),
		},
		callId: randomUUID(),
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
