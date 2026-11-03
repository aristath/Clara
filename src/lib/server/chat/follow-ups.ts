import { chatStore } from "./file-store"
import { sessionIsLocked } from "./privacy"
import { getChatRun, onChatRunComplete } from "./run-state"
import { startPersistentChatRun } from "./runner"
import { loadProfiles, runWithUserContext } from "../core/users"
import { getToolJobStore } from "../tools/jobs/runtime-store"
import { conversationStateQuery } from "./state-engine.ts"
import { followUpCandidates } from "./follow-up-store"

function locked(sessionId?: string): boolean {
	const session = sessionId ? chatStore().session(sessionId) : null
	return session ? sessionIsLocked(session) : false
}
export function followUpAvailable(sessionId?: string): boolean {
	return sessionId
		? conversationStateQuery("follow-up", {
				command: "available",
				directory: chatStore().directory,
				id: sessionId,
				locked: locked(sessionId),
			})
		: false
}
export function followUpSeconds(value: unknown): number {
	return conversationStateQuery("follow-up", { command: "seconds", value })
}
export function requestFollowUp(sessionId: string, messageId: number, invocationId: string, seconds: unknown): number {
	const run = getChatRun(null, sessionId)
	return conversationStateQuery("follow-up", {
		command: "request",
		directory: chatStore().directory,
		id: sessionId,
		messageId,
		invocationId,
		seconds,
		locked: locked(sessionId),
		run: run
			? {
					id: run.id,
					status: run.status,
					aborted: run.abort.signal.aborted,
					assistantMessageId: run.assistantMessageId,
					createdAt: run.createdAt,
				}
			: null,
	})
}
/** Go owns admission; no await separates its durable claim from ordinary run creation. */
export function runFollowUpTick(): number {
	const candidates = followUpCandidates(chatStore().directory)
	for (const failure of candidates.errors) console.error("Follow-up deferred", failure.id, failure.error)
	let delay = 1000
	for (const sessionId of candidates.ids) {
		try {
			const plan = getToolJobStore().files.request<{
				delay: number
				run?: { body: Parameters<typeof startPersistentChatRun>[0]; runId: string }
			}>("followUpPlan", { sessionId, locked: locked(sessionId), runStatus: getChatRun(null, sessionId)?.status })
			delay = Math.min(delay, plan.delay)
			if (plan.run) {
				const { completion } = startPersistentChatRun(plan.run.body, plan.run.runId)
				void completion.catch((error) => console.error("Follow-up generation failed:", error))
			}
		} catch (error) {
			console.error("Follow-up deferred", sessionId, error)
		}
	}
	return delay
}

let timer: ReturnType<typeof setTimeout> | undefined
let stopped = true
let active: Promise<void> | undefined
let unsubscribe: (() => void) | undefined
function arm(delay: number): void {
	if (stopped) return
	if (timer) clearTimeout(timer)
	timer = setTimeout(
		() => {
			active = (async () => {
				let next = 1000
				for (const profile of await loadProfiles()) {
					if (stopped) return
					try {
						next = Math.min(next, runWithUserContext(profile.id, runFollowUpTick))
					} catch (error) {
						console.error(`Follow-up scheduling deferred for ${profile.id}:`, error)
					}
				}
				arm(next)
			})()
				.catch((error) => {
					console.error("Follow-up scheduling failed:", error)
					arm(1000)
				})
				.finally(() => {
					active = undefined
				})
		},
		Math.max(0, delay),
	)
	timer.unref?.()
}
export function startFollowUps(): void {
	if (!stopped) return
	stopped = false
	unsubscribe = onChatRunComplete(() => {
		if (!active) arm(0)
	})
	arm(0)
}
export async function stopFollowUps(): Promise<void> {
	stopped = true
	if (timer) clearTimeout(timer)
	unsubscribe?.()
	unsubscribe = undefined
	await active
}
