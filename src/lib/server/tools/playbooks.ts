import { assertInnerPlaybookAllowed, innerPlaybookAllowed } from "../inner-voice/playbook-policy"
import { loadSettings } from "../core/settings"
import type { ToolPermissionScope } from "./permissions"
import { RuntimeShutdownError } from "../core/shutdown"
import { setTimeout as delay } from "node:timers/promises"
import { errorMessage } from "@clara/shared"
import { isSpeechSettings } from "@clara/shared/speech"
import { currentUserId } from "../core/users"
import { getAppHandle, type PlaybookRun, type PlaybookRunStatus } from "../core/app-store"
import { llmString } from "../llm/strings"
import { cancelManualPlaybookRun, startManualPlaybookRun } from "../playbooks/manual-runs"
import { getPlaybookByName, listPlaybooks } from "../playbooks/definitions"
import { normalizePlaybookInputs } from "../playbooks/input-values"
import { optionalFiniteNumberArg, requiredStringArg, type BuiltinTool } from "./types"
import { decodePlaybookResult } from "../playbooks/result"

const PLAYBOOK_RUN_TERMINAL_STATUSES = new Set<PlaybookRunStatus>(["succeeded", "failed", "cancelled", "interrupted"])
const PLAYBOOK_RUN_WAIT_POLL_MS = 1000
const PLAYBOOK_RUN_MAX_WAIT_SECONDS = 300

interface PlaybookRunOutput {
	stepId: string | null
	label: string | null
	output: string
}

function normalizeWaitSeconds(value: unknown): number {
	const seconds = optionalFiniteNumberArg(value, "wait_seconds")
	if (seconds === undefined) return 0
	if (seconds < 0) throw new Error("wait_seconds must be greater than or equal to 0")
	return Math.min(PLAYBOOK_RUN_MAX_WAIT_SECONDS, Math.floor(seconds))
}

function latestPlaybookRunOutput(runId: string): PlaybookRunOutput | null {
	return getAppHandle().getPlaybookRunOutput(runId)
}

async function readPlaybookRun(
	runId: string,
	waitSeconds: number,
	signal?: AbortSignal,
): Promise<{ run: PlaybookRun; output: PlaybookRunOutput | null; waitedMs: number }> {
	signal?.throwIfAborted()
	const startedAt = Date.now()
	const deadline = startedAt + waitSeconds * 1000
	let run = getAppHandle().getPlaybookRun(runId)
	while (run && !PLAYBOOK_RUN_TERMINAL_STATUSES.has(run.status) && Date.now() < deadline) {
		try {
			await delay(Math.min(PLAYBOOK_RUN_WAIT_POLL_MS, Math.max(1, deadline - Date.now())), undefined, {
				signal,
				ref: false,
			})
		} catch (error) {
			// Cancellation cannot undo a completed save. Prefer a proven terminal outcome.
			const completed = getAppHandle().getPlaybookRun(runId)
			if (!signal?.aborted || !completed || !PLAYBOOK_RUN_TERMINAL_STATUSES.has(completed.status)) throw error
		}
		run = getAppHandle().getPlaybookRun(runId)
	}
	if (!run) throw new Error(`Playbook run "${runId}" not found`)
	return {
		run,
		output: latestPlaybookRunOutput(runId),
		waitedMs: Date.now() - startedAt,
	}
}

function formatPlaybookRunResult(run: PlaybookRun, output: PlaybookRunOutput | null, waitedMs: number): string {
	const waited = waitedMs >= 500 ? ` Waited ${Math.round(waitedMs / 1000)}s.` : ""
	const title = run.title ? ` "${run.title}"` : ""
	if (run.status === "succeeded") {
		return output
			? `Playbook run${title} (${run.id}) succeeded.${waited}\nFinal output from ${output.label ?? output.stepId ?? "last completed step"}:\n${decodePlaybookResult(output.output)?.text ?? output.output}`
			: `Playbook run${title} (${run.id}) succeeded.${waited}\nNo final step output was recorded.`
	}
	if (run.status === "failed") {
		const parts = [`Playbook run${title} (${run.id}) failed: ${run.error ?? "unknown error"}.${waited}`]
		if (output)
			parts.push(
				`Last completed output from ${output.label ?? output.stepId ?? "last completed step"}:\n${output.output}`,
			)
		return parts.join("\n")
	}
	if (run.status === "cancelled" || run.status === "interrupted") {
		return `Playbook run${title} (${run.id}) is ${run.status}.${run.error ? ` ${run.error}` : ""}${waited}`
	}
	const currentStep = run.currentStepId ? ` Current step: ${run.currentStepId}.` : ""
	return `Playbook run${title} (${run.id}) is ${run.status}.${currentStep}${waited}`
}

export const playbookTools: BuiltinTool[] = [
	{
		name: "list_playbooks",
		definition: {
			type: "function",
			function: {
				name: "list_playbooks",
				description: "",
				parameters: {
					type: "object",
					properties: {},
				},
			},
		},
		execute: async (_args, ctx) => {
			const scope: ToolPermissionScope | undefined = ctx?.profile
				? { profile: ctx.profile, sessionId: ctx.sessionId, settings: await loadSettings() }
				: undefined
			const playbooks = listPlaybooks().filter((p) => innerPlaybookAllowed(p, scope))
			const lines = playbooks.map((playbook) => {
				const description = playbook.description?.trim()
				return `- ${playbook.id}: ${playbook.name}${description ? ` - ${description}` : ""}`
			})
			return {
				ok: true,
				text: llmString("tool_results.playbook.list", {
					count: playbooks.length,
					playbooks: lines.join("\n") || "(none)",
				}),
				data: {
					count: playbooks.length,
					playbooks: playbooks.map((playbook) => ({
						id: playbook.id,
						name: playbook.name,
						description: playbook.description ?? "",
					})),
				},
			}
		},
	},
	{
		name: "run_playbook",
		definition: {
			type: "function",
			function: {
				name: "run_playbook",
				description: "",
				parameters: {
					type: "object",
					properties: {
						playbook_id: { type: "string", description: "" },
						inputs: {
							type: "object",
							additionalProperties: {},
							description: "",
						},
						reasoning_effort: { type: "string", description: "" },
					},
					required: ["playbook_id"],
				},
			},
		},
		execute: async (args, ctx) => {
			ctx?.signal?.throwIfAborted()
			if (ctx?.playbookId)
				throw new Error(
					"Use the runPlaybook() helper for nested playbooks; queueing and waiting inside a running playbook would deadlock",
				)
			const requestedPlaybook = requiredStringArg(args.playbook_id ?? args.playbook, "playbook_id").trim()
			const playbook = getPlaybookByName(requestedPlaybook)
			if (!playbook) throw new Error(`Playbook "${requestedPlaybook}" not found`)

			assertInnerPlaybookAllowed(
				playbook,
				ctx?.profile
					? { profile: ctx.profile, sessionId: ctx.sessionId, settings: await loadSettings() }
					: undefined,
			)
			const inputs = normalizePlaybookInputs(args.inputs)
			const { playbookRunId } = await startManualPlaybookRun({
				playbookId: playbook.id,
				runId: ctx?.parentJobId,
				triggeringUserId: currentUserId(),
				body: { inputs, reasoning_effort: args.reasoning_effort },
			})

			const cancel = () => {
				if (!(ctx?.signal?.reason instanceof RuntimeShutdownError))
					cancelManualPlaybookRun(playbook.id, playbookRunId)
			}
			ctx?.signal?.addEventListener("abort", cancel, { once: true })
			if (ctx?.signal?.aborted) cancel()
			try {
				const { run, output, waitedMs } = await readPlaybookRun(playbookRunId, Infinity, ctx?.signal)
				return await completedRunResult(run, output, waitedMs)
			} finally {
				ctx?.signal?.removeEventListener("abort", cancel)
			}
		},
	},
	{
		name: "read_playbook_run",
		definition: {
			type: "function",
			function: {
				name: "read_playbook_run",
				description: "",
				parameters: {
					type: "object",
					properties: {
						run_id: { type: "string", description: "" },
						wait_seconds: { type: "number", description: "" },
					},
					required: ["run_id"],
				},
			},
		},
		execute: async (args, ctx) => {
			const runId = requiredStringArg(args.run_id ?? args.runId, "run_id").trim()
			const waitSeconds = normalizeWaitSeconds(args.wait_seconds ?? args.waitSeconds)
			try {
				const { run, output, waitedMs } = await readPlaybookRun(runId, waitSeconds, ctx?.signal)
				return await completedRunResult(run, output, waitedMs)
			} catch (err: unknown) {
				if (ctx?.signal?.aborted) throw err
				return {
					ok: false,
					text: `Could not read playbook run "${runId}": ${errorMessage(err)}`,
					data: { runId, status: "not_found" },
				}
			}
		},
	},
]

async function completedRunResult(run: PlaybookRun, output: PlaybookRunOutput | null, waitedMs: number) {
	const structured = run.status === "succeeded" && output ? decodePlaybookResult(output.output) : null
	if (structured?.attachments?.length) {
		const { getAsset } = await import("../chat/assets")
		if (
			structured.attachments.some(
				(attachment) => !isSpeechSettings(attachment.speech) && !getAsset(attachment.assetId),
			)
		)
			throw new Error("Playbook result image is not available in this user's media library")
	}
	return {
		ok: !["failed", "cancelled", "interrupted"].includes(run.status),
		...(structured?.attachments?.length ? { attachments: structured.attachments } : {}),
		...(structured?.artifacts?.length ? { artifacts: structured.artifacts } : {}),
		text: formatPlaybookRunResult(run, output, waitedMs),
		data: {
			runId: run.id,
			playbookId: run.playbookId,
			status: run.status,
			final: PLAYBOOK_RUN_TERMINAL_STATUSES.has(run.status),
			currentStepId: run.currentStepId,
			outputStepId: output?.stepId ?? null,
			waitedSeconds: Math.round(waitedMs / 1000),
			...(structured?.data ? { output: structured.data } : {}),
		},
	}
}
