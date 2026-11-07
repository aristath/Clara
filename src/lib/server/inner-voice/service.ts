import { persistConversationState } from "$lib/server/chat/state-engine"
import { loadDeviceSettings } from "../core/settings"
import { getChatRun } from "../chat/run-state"
import { startPersistentChatRun } from "../chat/runner"
import { runWithUserContext } from "../core/users"
import { RuntimeShutdownError } from "../core/shutdown"
import { getToolJobStore } from "../tools/jobs/runtime-store"
import { updateThought, thoughtCandidates, prepareThought, completeThought } from "./store"

let timer: ReturnType<typeof setTimeout> | undefined
let running: Promise<boolean> | undefined
let controller = new AbortController()
let stopped = true

export function thoughtWorkPending(id: string): boolean {
	const runStatus = getChatRun(null, id)?.status
	if (runStatus === "running") return true
	return getToolJobStore().files.request("thoughtPending", { sessionId: id, runStatus })
}

/** One generation per turn; durable private chat metadata owns continuation, not a second log. */
export async function runInnerThoughtTick(signal?: AbortSignal): Promise<boolean> {
	return runWithUserContext("clara", async () => {
		if (loadDeviceSettings().subconsciousEnabled === false) return false
		const candidates = thoughtCandidates()
		for (const id of candidates) {
			signal?.throwIfAborted()
			try {
				if (thoughtWorkPending(id)) continue
				const prepared = prepareThought(id)
				if (!prepared) continue
				const { previous, ...input } = prepared
				const { run, completion } = await startPersistentChatRun({ sessionId: id, ...input })
				// Completion can reject while its metadata is waiting for storage.
				// The original promise is still awaited below.
				void completion.catch(() => undefined)
				const abort = () => run.abort.abort(signal?.reason)
				signal?.addEventListener("abort", abort, { once: true })
				if (signal?.aborted) abort()
				try {
					await persistConversationState(() => updateThought(id, { lastRunId: run.id }), signal)
					await completion
					if (signal?.aborted) return true
					await persistConversationState(() => completeThought(id, previous, run), signal)
				} finally {
					signal?.removeEventListener("abort", abort)
				}
				return true
			} catch (error) {
				if (signal?.aborted) throw error
				console.warn(`Private thought ${id} deferred; its work was preserved.`, error)
			}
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
