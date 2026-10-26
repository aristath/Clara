import { randomUUID } from "node:crypto"
import { chatStore } from "./file-store"
import { isInternalSessionMetadata } from "./internal-sessions"
import { sessionIsLocked } from "./privacy"
import { queuedRecords } from "./queue-store"
import { getChatRun, onChatRunComplete } from "./run-state"
import { startPersistentChatRun } from "./runner"
import { allChatRunRecords, getChatRunRecord } from "../observability/chat-run-history"
import { loadProfiles, runWithUserContext } from "../core/users"
import { getToolJobStore } from "../tools/jobs/runtime-store"
import { terminalJobStatuses } from "../tools/jobs/store"
import { normalizeNumber } from "../tools/argument-normalization"
import {
	cancelFollowUp,
	followUpSourceHash,
	invalidateFollowUp,
	pendingFollowUps,
	readFollowUp,
	saveFollowUp,
} from "./follow-up-store"

export function followUpAvailable(sessionId?: string): boolean {
	const session = sessionId ? chatStore().session(sessionId) : null
	return (
		!!session &&
		session.archived_at === null &&
		!isInternalSessionMetadata(session.meta) &&
		!sessionIsLocked(session)
	)
}
export function followUpSeconds(value: unknown): number {
	const seconds = normalizeNumber(value)
	return typeof seconds === "number" && Number.isFinite(seconds) && seconds >= 0 ? seconds : 30
}
export function requestFollowUp(sessionId: string, messageId: number, invocationId: string, seconds: unknown): number {
	if (!followUpAvailable(sessionId))
		throw new Error("Follow-ups are available only in normal, unlocked foreground chats")
	const run = getChatRun(null, sessionId)
	if (run?.status !== "running" || run.abort.signal.aborted || run.assistantMessageId !== messageId)
		throw new Error("A follow-up requires its current response and active run")
	const files = chatStore(),
		old = readFollowUp(files.directory, sessionId)
	if (old?.sourceRunId === run.id) {
		const repeated = old.requests.find((r) => r.id === invocationId)
		if (repeated) return repeated.seconds
	}
	const value = followUpSeconds(seconds)
	saveFollowUp(files.directory, {
		sessionId,
		sourceRunId: run.id,
		sourceMessageId: messageId,
		startedAt: run.createdAt,
		lastUserId: files.messages(sessionId).findLast((m) => m.role === "user" && m.id < messageId)?.id ?? 0,
		requests: [...(old?.sourceRunId === run.id ? old.requests : []), { id: invocationId, seconds: value }],
		dueAt: null,
		sourceHash: null,
		status: "pending",
	})
	return value
}

/** One synchronous admission decision. No await separates validation, durable claim and run creation. */
export function runFollowUpTick(): number {
	const files = chatStore()
	let delay = 1000
	for (let value of pendingFollowUps(files.directory)) {
		const chat = files.read(value.sessionId)
		if (!chat || !followUpAvailable(value.sessionId)) {
			cancelFollowUp(files.directory, value.sessionId)
			continue
		}
		if (
			value.status === "claimed" &&
			(getChatRunRecord(value.runId!, true) || chat.messages.some((m) => m.request_id === `run:${value.runId}`))
		) {
			saveFollowUp(files.directory, { ...value, status: "finished" })
			continue
		}
		invalidateFollowUp(files.directory, chat)
		value = readFollowUp(files.directory, value.sessionId)!
		if (value.status === "cancelled") continue
		if (queuedRecords().some((r) => r.session_id === value.sessionId && ["queued", "running"].includes(r.status))) {
			cancelFollowUp(files.directory, value.sessionId)
			continue
		}
		if (getChatRun(null, value.sessionId)?.status === "running") continue
		const source = getChatRunRecord(value.sourceRunId, true)
		if (source?.status !== "done") {
			cancelFollowUp(files.directory, value.sessionId)
			continue
		}
		const jobs = getToolJobStore()
			.sessionJobs(value.sessionId)
			.filter((job) => job.createdAt >= value.startedAt)
		if (
			jobs.some(
				(job) =>
					!terminalJobStatuses.includes(job.status) ||
					(job.mode === "async" && job.deliveredAt === null && job.status !== "cancelled") ||
					["queued", "running"].includes(getToolJobStore().files.get(job.id)?.event?.status ?? ""),
			)
		)
			continue
		const runs = allChatRunRecords().filter((r) => r.refId === value.sessionId && r.createdAt >= value.startedAt)
		if (runs.some((r) => r.status !== "done")) {
			cancelFollowUp(files.directory, value.sessionId)
			continue
		}
		if (value.dueAt === null) {
			const finishedAt = Math.max(
				source.updatedAt,
				...runs.map((r) => r.updatedAt),
				...jobs.map((j) => j.updatedAt),
			)
			// Avoid overflow without restricting the chosen seconds or allowing long setTimeout overflow.
			value = {
				...value,
				dueAt: finishedAt + Math.min(Number.MAX_VALUE - finishedAt, value.requests.at(-1)!.seconds * 1000),
				sourceHash: followUpSourceHash(chat.messages.find((m) => m.id === value.sourceMessageId)!),
			}
			saveFollowUp(files.directory, value)
		}
		if (value.dueAt! > Date.now()) {
			delay = Math.min(delay, value.dueAt! - Date.now())
			continue
		}
		const anchor = chat.messages.at(-1)
		if (anchor?.role !== "assistant" || anchor.state !== "final") {
			cancelFollowUp(files.directory, value.sessionId)
			continue
		}
		value = { ...value, status: "claimed", runId: value.runId ?? randomUUID() }
		saveFollowUp(files.directory, value)
		const { completion } = startPersistentChatRun(
			{
				sessionId: value.sessionId,
				agentId: chat.metadata.agent_id ?? undefined,
				messages: chat.messages.map((m) => ({ id: m.id, role: m.role, content: m.content })),
				newThoughtMessageId: anchor.id,
				followUp: true,
			},
			value.runId,
		)
		// Do not overwrite a new schedule deliberately emitted by this generation.
		void completion.catch((error) => console.error("Follow-up generation failed:", error))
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
