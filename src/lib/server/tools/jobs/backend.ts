import { loadSettings } from "../../core/settings"
import { expandSettings } from "../../core/workspace"
import { acquireMcpPool } from "../../integrations/mcp-pool"
import { getResolvedMcpTools, callMCPToolByRawName } from "../../integrations/mcp"
import { callBuiltinTool } from "../registry"
import { assertToolAllowed } from "../permissions"
import { listSkills } from "../../instructions/skills"
import { runSubAgent } from "../../chat/context"
import { himalayaProcessStatus, himalayaProcessCancel } from "../../integrations/himalaya"
import { phoneDeviceCommandStatus, cancelPhoneDeviceCommand } from "../../phone-device/commands"
import { phoneNotificationCommandStatus } from "../../phone-notifications/commands"
import { object, normalizeOutcome } from "./outcome"
import type { ToolJob } from "./store"
import { toolResultToText, type ToolResult } from "../types"
import { errorMessage, reasoningOptions } from "@clara/shared"
import { currentUserId } from "../../core/users"
import { getAppHandle } from "../../core/app-store"
import { resolvePhoneDevice } from "../phone-device"
import { phoneContextObservation } from "../../phone-context/store"
import { workflowNames } from "../workflows/spec"
import { videoJobStatus, cancelVideo } from "../../integrations/videogen"
import { completeVideo } from "../videos"
import { comicCoordinator, cancelComic } from "../comic-strips/runtime"
import { workflowCoordinator, cancelWorkflow } from "../workflows/runtime"
import { getToolJobExecutor } from "./service"
import { getSessionGoal } from "../../chat/goals"
import { COMIC_AGENT_TOOLS } from "../comic-strips/coordinator"
import { executeComicAgent } from "../comic-strips/agents"

export async function executeDetachedTool(job: ToolJob, signal: AbortSignal): Promise<string | ToolResult> {
	signal.throwIfAborted()
	const settings = expandSettings(await loadSettings())
	assertToolAllowed(
		{ profile: job.owner.profile ?? "chat", settings, sessionId: job.owner.sessionId },
		COMIC_AGENT_TOOLS.has(job.name) ? "generate_comic_strip" : job.name,
	)
	if (job.owner.goalId) {
		const goal = getSessionGoal(job.owner.sessionId)
		if (goal?.id !== job.owner.goalId || ["completed", "cancelled"].includes(goal.status))
			return { ok: false, text: "The goal was closed before this job started.", data: { cancelled: true } }
	}
	if (["tool_job_wait", "tool_job_cancel"].includes(job.name))
		getToolJobExecutor().store.assertNotAncestor(job.owner.parentJobId, job.args.job_id)
	if (job.name === "generate_comic_strip") return comicCoordinator(getToolJobExecutor().store).start(job)
	if (COMIC_AGENT_TOOLS.has(job.name)) {
		assertToolAllowed(
			{ profile: job.owner.profile ?? "chat", settings, sessionId: job.owner.sessionId },
			"generate_comic_strip",
		)
		return executeComicAgent(job, getToolJobExecutor().store, signal)
	}
	if (workflowNames.has(job.name)) return workflowCoordinator(getToolJobExecutor().store).start(job)
	if (job.name.startsWith("mcp__")) return callMcp(job.name, job.args, signal)
	const skills = await listSkills()
	const result = await callBuiltinTool(job.name, job.args, {
		reasoningLevels: reasoningOptions(settings).levels,
		signal,
		sessionId: job.owner.sessionId,
		parentJobId: job.id,
		mediaGenerationOnly:
			!!job.owner.parentJobId &&
			getToolJobExecutor().store.get(job.owner.parentJobId)?.name === "generate_comic_strip",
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

async function callMcp(name: string, args: Record<string, unknown>, signal: AbortSignal): Promise<string | ToolResult> {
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
		signal.throwIfAborted()
		return await callMCPToolByRawName(resolved.handle, resolved.rawToolName, args, name)
	} finally {
		await lease.release()
	}
}

export async function pollExternalJobs(job: ToolJob, signal: AbortSignal): Promise<ToolResult | null> {
	if (job.external.some((external) => external.kind === "comic_strip"))
		return comicCoordinator(getToolJobExecutor().store).poll(job, signal)
	const video = job.external.find((external) => external.kind === "video")
	if (video) {
		let status
		try {
			status = await videoJobStatus(video.id, signal)
		} catch (error) {
			if (signal.aborted) throw error
			return null // A transient observation failure never replays generation.
		}
		if (!status)
			return {
				ok: false,
				text: `Video job ${video.id} is missing; do not generate a duplicate automatically.`,
				data: { outcomeUnknown: true },
			}
		return completeVideo(status, {
			tool: job.name,
			job_id: job.id,
			session_id: job.owner.sessionId ?? null,
			prompt: typeof job.args.prompt === "string" ? job.args.prompt : null,
			parameters: job.args,
		})
	}
	if (job.external.some((external) => external.kind === "workflow"))
		return workflowCoordinator(getToolJobExecutor().store).poll(job, signal)
	const outcomes: Record<string, unknown>[] = []
	let pending = false
	let unknown = false
	for (const external of job.external) {
		signal.throwIfAborted()
		try {
			if (external.kind === "himalaya") {
				const result = normalizeOutcome(job.name, himalayaProcessStatus(external.id))
				if (result.data?.running === true) return null
				return result
			}
			let status: Record<string, unknown> | null
			if (external.kind === "phone") status = phoneDeviceCommandStatus(external.id)
			else if (external.kind === "phone_notification") {
				const { getUserStateHandle } = await import("../../core/user-db")
				getUserStateHandle()
					.db.prepare(
						"UPDATE phone_notification_commands SET status = 'expired', completed_at = ? WHERE id = ? AND status = 'pending_confirmation' AND expires_at <= ?",
					)
					.run(Date.now(), external.id, Date.now())
				status = phoneNotificationCommandStatus(external.id)
			} else
				status = object(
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
	let refreshedLocation: Record<string, unknown> = {}
	if (job.name === "phone_location_current" && !failures.length && typeof outcomes[0]?.observation_id === "string") {
		const device = resolvePhoneDevice(Number(job.result?.data?.device_id), currentUserId(), getAppHandle())
		const observation = phoneContextObservation(outcomes[0].observation_id, device.pubkey)
		if (observation?.kind === "location")
			refreshedLocation = {
				fresh: true,
				location: { ...observation, content_boundary: "untrusted_external_data" },
			}
	}
	return {
		ok: !failures.length,
		text: failures.length
			? `External tool execution did not fully succeed: ${JSON.stringify(failures)}`
			: "External tool execution completed.",
		data: {
			...job.result?.data,
			...refreshedLocation,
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
		if (external.kind === "comic_strip") await cancelComic(job)
		else if (external.kind === "video") await cancelVideo(external.id)
		else if (external.kind === "workflow") await cancelWorkflow(job)
		else if (external.kind === "himalaya") await himalayaProcessCancel(external.id)
		else if (external.kind === "sentinel_run")
			await callMcp("mcp__sentinel__task_run_stop", { run_id: external.id }, new AbortController().signal)
		else if (external.kind === "phone") cancelPhoneDeviceCommand(external.id, "core:tool_job_cancel")
		else {
			const { getUserStateHandle } = await import("../../core/user-db")
			getUserStateHandle()
				.db.prepare(
					"UPDATE phone_notification_commands SET status = 'denied', completed_at = ?, completed_by = 'core:tool_job_cancel', result_json = ? WHERE id = ? AND status = 'pending_confirmation'",
				)
				.run(Date.now(), JSON.stringify({ message: "Cancelled before execution." }), external.id)
		}
	}
}
