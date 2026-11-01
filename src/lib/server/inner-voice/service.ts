import { loadDeviceSettings } from "../core/settings"
import { createHash } from "node:crypto"
import { chatStore } from "../chat/file-store"
import { isInnerThoughtMetadata } from "../chat/internal-sessions"
import { getChatRun } from "../chat/run-state"
import { startPersistentChatRun } from "../chat/runner"
import { queuedRecords } from "../chat/queue-store"
import { runWithUserContext } from "../core/users"
import { RuntimeShutdownError } from "../core/shutdown"
import { getToolJobStore } from "../tools/jobs/runtime-store"
import { terminalJobStatuses } from "../tools/jobs/store"
import { sourcePrompt, thoughtState, updateThought } from "./store"
import { normalizeContent } from "@clara/shared"

let timer: ReturnType<typeof setTimeout> | undefined
let running: Promise<boolean> | undefined
let controller = new AbortController()
let stopped = true

export function thoughtWorkPending(id: string): boolean {
	if (getChatRun(null, id)?.status === "running") return true
	if (queuedRecords().some((r) => r.session_id === id && ["queued", "running"].includes(r.status))) return true
	return getToolJobStore()
		.sessionJobs(id)
		.some(
			(job) =>
				!terminalJobStatuses.includes(job.status) ||
				(job.deliveredAt === null && job.status !== "cancelled") ||
				["queued", "running"].includes(getToolJobStore().files.get(job.id)?.event?.status ?? ""),
		)
}

/** One generation per turn; durable private chat metadata owns continuation, not a second log. */
export async function runInnerThoughtTick(signal?: AbortSignal): Promise<boolean> {
	return runWithUserContext("clara", async () => {
		if (loadDeviceSettings().subconsciousEnabled === false) return false
		const files = chatStore()
		const candidates = files
			.sessions()
			.filter((s) => s.archived_at === null && isInnerThoughtMetadata(s.meta))
			.sort((a, b) => a.updated_at - b.updated_at)
		for (const session of candidates) {
			signal?.throwIfAborted()
			const state = thoughtState(session.id)!
			if (state.status !== "active" || thoughtWorkPending(session.id)) continue
			const prompt = sourcePrompt(state.source)
			if (prompt === null) {
				updateThought(session.id, { status: "source_missing" })
				continue
			}
			if (!files.messages(session.id).length) files.appendMessage(session.id, "user", normalizeContent(prompt))
			const messages = files.messages(session.id).map((m) => ({ id: m.id, role: m.role, content: m.content }))
			const previous = messages.findLast((m) => m.role === "assistant")
			const { run, completion } = startPersistentChatRun({
				sessionId: session.id,
				messages,
				...(previous ? { newThoughtMessageId: previous.id } : {}),
			})
			updateThought(session.id, { lastRunId: run.id })
			const abort = () => run.abort.abort(signal?.reason)
			signal?.addEventListener("abort", abort, { once: true })
			try {
				await completion
				if (signal?.aborted || thoughtState(session.id)?.status !== "active") return true
				const failures = run.status === "done" ? 0 : (state.failures ?? 0) + 1
				const text = run.assistantContent.trim()
				const outputHash = createHash("sha256").update(text).digest("hex")
				const repeats =
					!run.toolParts.length && (!text || outputHash === state.lastOutputHash)
						? (state.repetitions ?? 0) + 1
						: 0
				updateThought(session.id, {
					failures,
					repetitions: repeats,
					lastOutputHash: outputHash,
					...(failures >= 3 || repeats >= 3
						? {
								status: "paused",
								pauseReason:
									failures >= 3
										? "Repeated execution failures"
										: "Repeated identical or empty generations",
							}
						: {}),
				})
			} finally {
				signal?.removeEventListener("abort", abort)
			}
			return true
		}
		return false
	})
}

function arm(delay: number) {
	if (stopped) return
	timer = setTimeout(() => {
		running = runInnerThoughtTick(controller.signal)
			.catch((error: unknown) => {
				if (!controller.signal.aborted)
					console.warn(
						"Inner thought scheduling deferred:",
						error instanceof Error ? error.message : String(error),
					)
				return false
			})
			.finally(() => {
				running = undefined
				arm(1000)
			})
	}, delay)
	timer.unref?.()
}
export function startInnerVoice(): void {
	if (!stopped) return
	stopped = false
	controller = new AbortController()
	arm(0)
}
export async function stopInnerVoice(): Promise<void> {
	stopped = true
	if (timer) clearTimeout(timer)
	controller.abort(new RuntimeShutdownError())
	await running
}
