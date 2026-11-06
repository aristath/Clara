import { reasoningOptions } from "../../llm/model-routing"
import { persistConversationState } from "../../chat/state-engine"
import { loadDeviceSettings, loadSettings } from "../../core/settings"
import { expandSettings } from "../../core/workspace"
import { acquireMcpPool } from "../../integrations/mcp-pool"
import { getResolvedMcpTools, callMCPToolByRawName } from "../../integrations/mcp"
import { callBuiltinTool } from "../registry"
import { assertToolAllowed } from "../permissions"
import { listSkills } from "../../instructions/skills"
import { runSubAgent } from "../../chat/context"

import { object } from "./outcome"
import type { ToolJob } from "./store"
import { toolResultToText, type ToolResult } from "../types"
import { errorMessage } from "@clara/shared"
import { workflowNames } from "../workflows/spec"
import { videoJobStatus, cancelVideo, type VideoJob } from "../../integrations/videogen"
import { completeVideo, videoOrigin, renderVideo } from "../../playbooks/video-render"
import { workflowCoordinator, cancelWorkflow } from "../workflows/runtime"
import { getToolJobExecutor } from "./service"
import { getToolJobStore } from "./runtime-store"
import { isolatedAgent } from "../isolated-agent"

export async function executeDetachedTool(job: ToolJob, signal: AbortSignal): Promise<string | ToolResult> {
	signal.throwIfAborted()
	const settings = expandSettings(await loadSettings())
	if (job.name === "image_render") {
		const { renderImage } = await import("../../playbooks/image-render")
		return renderImage(job, signal)
	}
	if (job.name === "video_render") {
		const { renderVideo } = await import("../../playbooks/video-render")
		return renderVideo(job, signal)
	}

	const authorize = () =>
		persistConversationState(
			() =>
				assertToolAllowed(
					{
						profile: job.owner.profile ?? "chat",
						settings: loadDeviceSettings(),
						sessionId: job.owner.sessionId,
					},
					job.name,
				),
			signal,
		)
	await authorize()
	if (["tool_job_wait", "tool_job_cancel"].includes(job.name))
		getToolJobExecutor().store.assertNotAncestor(job.owner.parentJobId, job.args.job_id)
	if (workflowNames.has(job.name)) return workflowCoordinator(getToolJobExecutor().store).start(job)
	if (job.name === "spawn_agent") return isolatedAgent(job.args, signal)
	if (job.name.startsWith("mcp__"))
		return callMcp(job.name, job.args, signal, `${job.owner.runId}:${job.callId}`, authorize)
	const skills = await listSkills()
	await authorize()
	signal.throwIfAborted()
	const result = await callBuiltinTool(job.name, job.args, {
		profile: job.owner.profile,
		invocationId: `${job.owner.runId}:${job.callId}`,
		messageId: job.owner.messageId,
		reasoningLevels: reasoningOptions(settings).levels,
		signal,
		sessionId: job.owner.sessionId,
		parentJobId: job.id,
		playbookRunId: job.owner.playbookRunId,
		skills,
		agentRunner: async (prompt, opts) =>
			runSubAgent({
				prompt,
				opts: {
					...opts,
					parentSessionId: job.owner.sessionId,
					parentJobId: job.id,
					profile: job.owner.profile,
					workspace: job.owner.workspace,
				},
				signal: opts?.signal ?? signal,
			}),
	})
	if (result === null) throw new Error(`Tool ${job.name} is no longer available`)
	return result
}

async function callMcp(
	name: string,
	args: Record<string, unknown>,
	signal: AbortSignal,
	invocationId?: string,
	authorize?: () => Promise<void>,
): Promise<string | ToolResult> {
	const settings = expandSettings(await loadSettings())
	const lease = await acquireMcpPool(settings.mcpServers ?? [], { waitForInitial: false, signal })
	try {
		let resolved = getResolvedMcpTools(lease.handles()).find((t) => t.name === name)
		if (!resolved) {
			for (const server of settings.mcpServers ?? []) {
				if (!name.startsWith(`mcp__${server.name.replace(/[^a-zA-Z0-9_-]/g, "_")}__`)) continue
				await lease.ensureConnected(server.name, { wait: true, signal })
				resolved = getResolvedMcpTools(lease.handles()).find((t) => t.name === name)
				if (resolved) break
			}
		}
		if (!resolved) throw new Error(`MCP tool ${name} is unavailable`)
		await authorize?.()
		signal.throwIfAborted()
		return await callMCPToolByRawName(resolved.handle, resolved.rawToolName, args, name, signal, invocationId)
	} finally {
		await lease.release()
	}
}

export async function pollExternalJobs(job: ToolJob, signal: AbortSignal): Promise<ToolResult | null> {
	const video = job.external.find((external) => external.kind === "video")
	if (video) {
		let status = video.metadata?.receipt as VideoJob | undefined
		if (!status) {
			let observed: VideoJob | null
			try {
				observed = await videoJobStatus(video.id, signal)
			} catch (error) {
				if (signal.aborted) throw error
				return null // A transient observation failure never replays generation.
			}
			if (!observed) {
				const resumed = await renderVideo(job, signal)
				return resumed.ok ? null : resumed
			}
			status = observed
			const store = getToolJobStore()
			if (store.readCheckpoint<{ input?: unknown }>(job.id, "video-submission.json")?.input)
				store.saveCheckpoint(job.id, { "video-submission.json": { accepted: true } })
			if (["queued", "running"].includes(status.status)) return null
			const receipt = status
			// Persist worker completion before publication; storage recovery no longer owns the GPU.
			getToolJobStore().pending(
				job.id,
				job.external.map((item) =>
					item === video ? { ...item, metadata: { ...item.metadata, receipt } } : item,
				),
				job.result ?? { ok: true, text: "Video rendered; saving media.", data: { video_job_id: video.id } },
			)
		}
		return completeVideo(status, videoOrigin(job), signal)
	}
	if (job.external.some((external) => external.kind === "workflow"))
		return workflowCoordinator(getToolJobExecutor().store).poll(job, signal)
	const outcomes: Record<string, unknown>[] = []
	let pending = false
	let unknown = false
	for (const external of job.external) {
		signal.throwIfAborted()
		if (external.kind !== "sentinel_run" && external.kind !== "sentinel_research") {
			unknown = true
			outcomes.push({ id: external.id, status: "unknown", error: "External job provider is unavailable." })
			continue
		}
		try {
			const status = object(
				JSON.parse(
					toolResultToText(await callMcp("mcp__sentinel__task_run_get", { run_id: external.id }, signal)),
				),
			)
			if (!status) {
				unknown = true
				outcomes.push({ id: external.id, status: "unknown" })
				continue
			}
			const state = status.status
			if (
				[
					"queued",
					"pending",
					"pending_confirmation",
					"pending_execution",
					"running",
					"acknowledged",
					"offered",
				].includes(String(state))
			)
				pending = true
			outcomes.push(status)
		} catch (error) {
			if (/not found|unknown process|does not exist/i.test(errorMessage(error))) {
				unknown = true
				outcomes.push({ id: external.id, status: "unknown", error: errorMessage(error) })
				continue
			}
			// A failed observation is not a failed job. Keep its handle and poll it
			// again, rather than replaying the action or inventing completion.
			pending = true
		}
	}
	if (pending) return null
	const failures = outcomes.filter(
		(item) => !["executed", "done", "completed", "succeeded"].includes(String(item.status)),
	)

	return {
		ok: !failures.length,
		text: failures.length
			? `External tool execution did not fully succeed: ${JSON.stringify(failures)}`
			: "External tool execution completed.",
		data: {
			...job.result?.data,
			outcomes,
			external: job.external,
			...(unknown ? { outcomeUnknown: true } : {}),
			...(failures.length ? { partialOutcome: true } : {}),
			...(outcomes.length === 1 ? { command: outcomes[0] } : {}),
		},
	}
}

export async function cancelExternalJobs(job: ToolJob): Promise<void> {
	for (const external of job.external) {
		if (external.kind === "video") await cancelVideo(external.id)
		else if (external.kind === "workflow") await cancelWorkflow(job)
		else if (external.kind === "sentinel_run")
			await callMcp("mcp__sentinel__task_run_stop", { run_id: external.id }, new AbortController().signal)
	}
}
