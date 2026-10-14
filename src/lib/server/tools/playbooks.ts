import { errorMessage } from "@clara/shared"
import { currentUserId } from "../core/users"
import { getAppHandle, type PlaybookRun, type PlaybookRunStatus } from "../core/app-db"
import { llmString } from "../llm/strings"
import { startManualPlaybookRun } from "../playbooks/manual-runs"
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

function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value)
}

function sleep(ms: number): Promise<void> {
	return new Promise((resolve) => {
		const timer = setTimeout(resolve, ms)
		timer.unref?.()
	})
}

function normalizeWaitSeconds(value: unknown): number {
	const seconds = optionalFiniteNumberArg(value, "wait_seconds")
	if (seconds === undefined) return 0
	if (seconds < 0) throw new Error("wait_seconds must be greater than or equal to 0")
	return Math.min(PLAYBOOK_RUN_MAX_WAIT_SECONDS, Math.floor(seconds))
}

function latestPlaybookRunOutput(runId: string): PlaybookRunOutput | null {
	const events = getAppHandle().listPlaybookRunEvents(runId, 10_000)
	for (let index = events.length - 1; index >= 0; index--) {
		const event = events[index]
		if (event.eventType !== "node:complete") continue
		if (!isRecord(event.payload)) continue
		if (typeof event.payload.output !== "string") continue
		return {
			stepId: event.stepId,
			label: typeof event.payload.label === "string" ? event.payload.label : event.stepId,
			output: event.payload.output,
		}
	}
	return null
}

async function readPlaybookRun(
	runId: string,
	waitSeconds: number,
): Promise<{ run: PlaybookRun; output: PlaybookRunOutput | null; waitedMs: number }> {
	const startedAt = Date.now()
	const deadline = startedAt + waitSeconds * 1000
	let run = getAppHandle().getPlaybookRun(runId)
	while (run && !PLAYBOOK_RUN_TERMINAL_STATUSES.has(run.status) && Date.now() < deadline) {
		await sleep(Math.min(PLAYBOOK_RUN_WAIT_POLL_MS, Math.max(1, deadline - Date.now())))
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
		execute: () => {
			const playbooks = listPlaybooks()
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
							additionalProperties: {
								anyOf: [
									{ type: "string" },
									{ type: "number" },
									{ type: "boolean" },
									{ type: "array", items: { type: "string" } },
								],
							},
							description: "",
						},
						reasoning_effort: { type: "string", description: "" },
					},
					required: ["playbook_id"],
				},
			},
		},
		execute: async (args) => {
			const requestedPlaybook = requiredStringArg(args.playbook_id ?? args.playbook, "playbook_id").trim()
			const playbook = getPlaybookByName(requestedPlaybook)
			if (!playbook) throw new Error(`Playbook "${requestedPlaybook}" not found`)

			const inputs = normalizePlaybookInputs(args.inputs)
			const { playbookRunId } = await startManualPlaybookRun({
				playbookId: playbook.id,
				triggeringUserId: currentUserId(),
				body: { inputs, reasoning_effort: args.reasoning_effort },
			})

			return {
				ok: true,
				text: llmString("tool_results.playbook.started", {
					playbook_name: playbook.name,
					playbook_id: playbook.id,
					run_id: playbookRunId,
				}),
				data: {
					runId: playbookRunId,
					playbookId: playbook.id,
					playbookName: playbook.name,
					status: "queued",
					inputs: inputs ?? {},
				},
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
		execute: async (args) => {
			const runId = requiredStringArg(args.run_id ?? args.runId, "run_id").trim()
			const waitSeconds = normalizeWaitSeconds(args.wait_seconds ?? args.waitSeconds)
			try {
				const { run, output, waitedMs } = await readPlaybookRun(runId, waitSeconds)
				const structured = run.status === "succeeded" && output ? decodePlaybookResult(output.output) : null
				if (structured?.attachments?.length) {
					const { getAsset } = await import("../chat/assets")
					if (structured.attachments.some((attachment) => !getAsset(attachment.assetId)))
						throw new Error("Playbook result image is not available in this user's media library")
				}
				return {
					ok: run.status === "succeeded",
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
			} catch (err: unknown) {
				return {
					ok: false,
					text: `Could not read playbook run "${runId}": ${errorMessage(err)}`,
					data: { runId, status: "not_found" },
				}
			}
		},
	},
]
