import { RuntimeShutdownError } from "../core/shutdown"
import { createHash } from "node:crypto"
import type { Settings } from "$lib/types/settings"
import { getAppHandle } from "../core/app-db"
import { currentUserId } from "../core/users"
import { startRunLog } from "../observability/run-logs"
import { getPlaybook, lintPlaybook } from "./definitions"
import { playbookContentHash } from "./hash"
import { normalizePlaybookInputs } from "./input-values"
import { acquirePlaybookRun } from "./run-guard"
import { pumpRun } from "./runner"
import { startLiveRunStream } from "./live-run-streams"
import type { ExecutionEvent } from "./execution-types"

export async function runNestedPlaybook(request: {
	parentRunId: string
	callId: string
	playbookId: string
	inputs?: Record<string, unknown>
	settings: Settings
	reasoningEffort?: string | null
	stack: string[]
	signal?: AbortSignal
	onEvent: (event: ExecutionEvent) => void
}): Promise<string> {
	request.signal?.throwIfAborted()
	if (request.stack.includes(request.playbookId))
		throw new Error(`Recursive playbook call: ${[...request.stack, request.playbookId].join(" -> ")}`)
	const playbook = getPlaybook(request.playbookId)
	const lint = lintPlaybook(request.playbookId)
	if (!playbook || !lint?.ok) throw new Error(lint?.errors.join("; ") ?? `Playbook "${request.playbookId}" not found`)
	const inputs = normalizePlaybookInputs(request.inputs) ?? {}
	const hash = playbookContentHash(playbook)
	const bytes = createHash("sha256").update(`${request.parentRunId}:${request.callId}`).digest().subarray(0, 16)
	bytes[6] = (bytes[6] & 15) | 80
	bytes[8] = (bytes[8] & 63) | 128
	const hex = bytes.toString("hex")
	const id = `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`
	const app = getAppHandle()
	const existing = app.getPlaybookRun(id)
	if (
		existing &&
		(existing.playbookId !== playbook.id ||
			existing.playbookHash !== hash ||
			existing.runAsUserId !== currentUserId() ||
			existing.reasoningEffort !== (request.reasoningEffort ?? null) ||
			JSON.stringify(existing.inputs) !== JSON.stringify(inputs))
	)
		throw new Error("Nested playbook definition, inputs, reasoning level, or execution user changed; cannot resume")
	if (!existing) {
		app.createPlaybookRun({
			id,
			playbookId: playbook.id,
			playbookHash: hash,
			reasoningEffort: request.reasoningEffort ?? null,
			mode: "manual",
			triggeringUserId: currentUserId(),
			runAsUserId: currentUserId(),
			title: playbook.name,
			inputs,
		})
		app.appendPlaybookRunEvent(request.parentRunId, "child_run", {
			runId: id,
			playbookId: playbook.id,
			callId: request.callId,
		})
	}
	const lastOutput = () => {
		const events = app.listPlaybookRunEvents(id, 1_000_000)
		for (let index = events.length - 1; index >= 0; index--) {
			const event = events[index]
			if (
				event.eventType === "node:complete" &&
				typeof (event.payload as { output?: unknown }).output === "string"
			)
				return (event.payload as { output: string }).output
		}
		throw new Error(`Nested playbook "${playbook.id}" has no completed output`)
	}
	if (existing?.status === "succeeded") return lastOutput()
	if (existing && ["failed", "cancelled"].includes(existing.status))
		throw new Error(existing.error ?? `Nested playbook "${playbook.id}" ${existing.status}`)
	const abort = new AbortController()
	const cancel = () => abort.abort(request.signal?.reason)
	request.signal?.addEventListener("abort", cancel, { once: true })
	if (request.signal?.aborted) cancel()
	let release: (() => void) | undefined
	try {
		release = acquirePlaybookRun(playbook.id, { source: "manual", runId: id, title: playbook.name, abort })
		startLiveRunStream(id)
		const status = await pumpRun(
			id,
			playbook,
			request.settings,
			{ abort },
			startRunLog(playbook.id, playbook.name, id),
			(line) => {
				const event = JSON.parse(line.slice(6)) as ExecutionEvent
				if (event.type === "node:token") request.onEvent(event)
			},
			{
				durablePlaybookRunId: id,
				initialOutputs: inputs,
				reasoningEffort: request.reasoningEffort,
				agentWorkOwned: true,
				playbookStack: [...request.stack, playbook.id],
			},
		)
		if (status !== "done")
			throw new Error(app.getPlaybookRun(id)?.error ?? `Nested playbook "${playbook.id}" ${status}`)
		return lastOutput()
	} catch (error) {
		if (!release)
			app.updatePlaybookRun(id, {
				status: request.signal?.reason instanceof RuntimeShutdownError ? "interrupted" : "failed",
				error: error instanceof Error ? error.message : String(error),
				completedAt: Date.now(),
			})
		throw error
	} finally {
		release?.()
		request.signal?.removeEventListener("abort", cancel)
	}
}
